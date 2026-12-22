// Background polling, single-reminder / escalation sweep, and scheduled cron runner.

import type { SupportedLanguage } from "../../../shared/contracts";
import type { Env } from "../env";
import { redactPii, sha256Hex } from "../db/crypto";
import {
  appendMessage,
  appendTimelineEvent,
  getShipmentById,
  listTenants,
  resolveTenantApiKey,
  updateConversation,
  updateShipment,
  updateTenantPollCursor,
  upsertShipmentFromTms,
  upsertTenant,
  type ConversationRow,
  type ShipmentRow,
} from "../db/repo";
import { TmsClient } from "../tms/client";
import { retryPendingWrites } from "../tms/outbox";

export interface PollNdrResult {
  tenantId: string;
  pagesFetched: number;
  fetched: number;
  inserted: number;
  skipped: number;
  errors: string[];
}

export interface SweepRemindersResult {
  tenantId: string;
  remindersSent: number;
  escalated: number;
  skipped: number;
}

export interface ScheduledTickResult {
  tenantsProcessed: number;
  polls: PollNdrResult[];
  retries: Array<{ tenantId: string; processed: number; confirmed: number; needsRetry: number }>;
  sweeps: SweepRemindersResult[];
}

const TERMINAL_SHIPMENT_STATUSES = new Set([
  "resolved_reattempt",
  "resolved_address",
  "resolved_prepaid",
  "resolved_rto",
  "opted_out",
  "escalated",
  "closed_polite",
]);

function effectiveLanguage(conv: ConversationRow): SupportedLanguage {
  if (conv.manual_language !== "auto") {
    return conv.manual_language as SupportedLanguage;
  }
  return conv.detected_language;
}

function defaultFormatReminder(args: {
  conversation: ConversationRow;
  shipment: ShipmentRow;
  language: SupportedLanguage;
}): string {
  const awb = args.shipment.awb;
  switch (args.language) {
    case "hinglish":
      return `Reminder: Aapke order (${awb}) ki delivery abhi pending hai. Kripya batayein kya aap reattempt schedule karna chahte hain, address update karna chahte hain, ya online payment karna chahte hain? Band karne ke liye STOP likhein.`;
    case "hi":
      return `अनुस्मारक: आपके ऑर्डर (${awb}) की डिलीवरी अभी लंबित है। कृपया बताएं कि क्या आप पुनः डिलीवरी शेड्यूल करना, पता अपडेट करना, या ऑनलाइन भुगतान करना चाहते हैं? रोकने के लिए STOP लिखें।`;
    case "ta":
      return `நினைவூட்டல்: உங்கள் ஆர்டர் (${awb}) டெலிவரி இன்னும் நிலுவையில் உள்ளது. மீண்டும் டெலிவரி தேதி, முகவரி மாற்றம், அல்லது ஆன்லைன் கட்டணம் வேண்டுமா என்று தெரிவிக்கவும். நிறுத்த STOP என அனுப்பவும்.`;
    default:
      return `Gentle reminder: Your delivery for order ${awb} is still waiting for your preference. Reply to reschedule, update your address, or switch to online payment. Reply STOP to opt out.`;
  }
}

export async function pollNdrFeed(opts: {
  db: D1Database;
  env: Env;
  tenantId: string;
  apiKey: string;
  maxPages?: number;
  fetchFn?: typeof fetch;
  sleepFn?: (ms: number) => Promise<void>;
}): Promise<PollNdrResult> {
  const maxPages = Math.max(1, opts.maxPages ?? 10);
  const tms = new TmsClient({
    baseUrl: opts.env.TMS_BASE_URL,
    apiKey: opts.apiKey,
    db: opts.db,
    fetchFn: opts.fetchFn,
    sleepFn: opts.sleepFn,
  });

  let pagesFetched = 0;
  let fetched = 0;
  let inserted = 0;
  let skipped = 0;
  const errors: string[] = [];
  let page: number | null = 1;
  let lastPage = 1;

  while (page !== null && pagesFetched < maxPages) {
    lastPage = page;
    try {
      const resp = await tms.listOpenNdrs({ status: "open", page, perPage: 50 });
      pagesFetched += 1;
      const items = Array.isArray(resp.data) ? resp.data : [];

      for (const event of items) {
        if (!event || !event.ndr_id || !event.awb) continue;
        fetched += 1;
        const { shipment, inserted: wasInserted } = await upsertShipmentFromTms(
          opts.db,
          opts.tenantId,
          event,
        );
        if (wasInserted) {
          inserted += 1;
          await appendTimelineEvent(opts.db, {
            tenantId: opts.tenantId,
            shipmentId: shipment.id,
            eventType: "ndr_ingested",
            actor: "system",
            summary: `Ingested NDR ${event.ndr_id} for ${event.awb} (${event.reason_code})`,
            details: {
              ndr_id: event.ndr_id,
              awb: event.awb,
              brand: event.brand,
              reason_code: event.reason_code,
              attempt_no: event.attempt_no,
            },
          });
        } else {
          skipped += 1;
        }
      }

      page = typeof resp.next_page === "number" && resp.next_page > page ? resp.next_page : null;
    } catch (err) {
      errors.push(redactPii(err instanceof Error ? err.message : String(err)));
      break;
    }
  }

  await updateTenantPollCursor(opts.db, opts.tenantId, lastPage);

  return {
    tenantId: opts.tenantId,
    pagesFetched,
    fetched,
    inserted,
    skipped,
    errors,
  };
}

export async function sweepReminders(opts: {
  db: D1Database;
  env: Env;
  tenantId: string;
  nowMs?: number;
  formatReminder?: (args: {
    conversation: ConversationRow;
    shipment: ShipmentRow;
    language: SupportedLanguage;
  }) => string;
}): Promise<SweepRemindersResult> {
  const nowMs = opts.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const parsedEscalationMin = Number(opts.env.ESCALATION_AFTER_REMINDER_MINUTES ?? "30");
  const escalationAfterMin =
    Number.isFinite(parsedEscalationMin) && parsedEscalationMin >= 0 ? parsedEscalationMin : 30;
  const escalationCutoffIso = new Date(nowMs - escalationAfterMin * 60_000).toISOString();
  const formatter = opts.formatReminder ?? defaultFormatReminder;

  let remindersSent = 0;
  let escalated = 0;
  let skipped = 0;

  // Phase 1: Send AT MOST ONE reminder for overdue, unpaused, active conversations.
  const dueRows = await opts.db
    .prepare(
      `SELECT * FROM conversations
       WHERE tenant_id = ?
         AND reminder_sent_at IS NULL
         AND reminder_due_at IS NOT NULL
         AND reminder_due_at <= ?
         AND bot_paused = 0
         AND opted_out = 0
         AND escalated_at IS NULL
         AND resolved_at IS NULL
         AND state NOT IN ('resolved', 'opted_out', 'escalated', 'closed_polite')`,
    )
    .bind(opts.tenantId, nowIso)
    .all<ConversationRow>();

  for (const conv of dueRows.results ?? []) {
    const shipment = await getShipmentById(opts.db, opts.tenantId, conv.shipment_id);
    if (!shipment || TERMINAL_SHIPMENT_STATUSES.has(shipment.status)) {
      skipped += 1;
      continue;
    }

    const lang = effectiveLanguage(conv);
    const text = formatter({ conversation: conv, shipment, language: lang });

    await appendMessage(opts.db, {
      tenantId: opts.tenantId,
      conversationId: conv.id,
      sender: "bot",
      text,
      language: lang,
      metadata: { kind: "single_reminder" },
      createdAt: nowIso,
    });

    await updateConversation(opts.db, conv.id, opts.tenantId, {
      reminder_sent_at: nowIso,
      reminder_due_at: null,
      updated_at: nowIso,
    });

    await appendTimelineEvent(opts.db, {
      tenantId: opts.tenantId,
      shipmentId: shipment.id,
      conversationId: conv.id,
      eventType: "reminder_sent",
      actor: "bot",
      summary: `Sent single follow-up reminder in ${lang}`,
      details: { language: lang },
      createdAt: nowIso,
    });

    remindersSent += 1;
  }

  // Phase 2: Escalate conversations with no customer reply after the reminder window.
  const escalateRows = await opts.db
    .prepare(
      `SELECT * FROM conversations
       WHERE tenant_id = ?
         AND reminder_sent_at IS NOT NULL
         AND reminder_sent_at <= ?
         AND bot_paused = 0
         AND opted_out = 0
         AND escalated_at IS NULL
         AND resolved_at IS NULL
         AND state NOT IN ('resolved', 'opted_out', 'escalated', 'closed_polite')`,
    )
    .bind(opts.tenantId, escalationCutoffIso)
    .all<ConversationRow>();

  for (const conv of escalateRows.results ?? []) {
    const shipment = await getShipmentById(opts.db, opts.tenantId, conv.shipment_id);
    if (!shipment || TERMINAL_SHIPMENT_STATUSES.has(shipment.status)) {
      skipped += 1;
      continue;
    }

    // Do not escalate if the customer replied after the reminder was sent.
    const replyAfterReminder = await opts.db
      .prepare(
        `SELECT id FROM messages
         WHERE tenant_id = ? AND conversation_id = ?
           AND sender = 'customer' AND created_at > ?
         LIMIT 1`,
      )
      .bind(opts.tenantId, conv.id, conv.reminder_sent_at)
      .first<{ id: string }>();

    if (replyAfterReminder) {
      skipped += 1;
      continue;
    }

    await updateConversation(opts.db, conv.id, opts.tenantId, {
      state: "escalated",
      escalated_at: nowIso,
      reminder_due_at: null,
      updated_at: nowIso,
    });

    await updateShipment(opts.db, opts.tenantId, shipment.id, {
      status: "escalated",
      updated_at: nowIso,
    });

    await appendTimelineEvent(opts.db, {
      tenantId: opts.tenantId,
      shipmentId: shipment.id,
      conversationId: conv.id,
      eventType: "escalated",
      actor: "system",
      summary: `Escalated to ops after ${escalationAfterMin}m with no reply following single reminder`,
      details: {
        reminder_sent_at: conv.reminder_sent_at,
        escalation_after_minutes: escalationAfterMin,
      },
      createdAt: nowIso,
    });

    escalated += 1;
  }

  return {
    tenantId: opts.tenantId,
    remindersSent,
    escalated,
    skipped,
  };
}

export async function runScheduledTick(
  env: Env,
  opts?: {
    nowMs?: number;
    maxPages?: number;
    formatReminder?: (args: {
      conversation: ConversationRow;
      shipment: ShipmentRow;
      language: SupportedLanguage;
    }) => string;
  },
): Promise<ScheduledTickResult> {
  const polls: PollNdrResult[] = [];
  const retries: Array<{
    tenantId: string;
    processed: number;
    confirmed: number;
    needsRetry: number;
  }> = [];
  const sweeps: SweepRemindersResult[] = [];

  const trimmedApiKey = env.TMS_API_KEY?.trim();
  const defaultTenantId =
    env.TMS_TENANT_ID?.trim() ||
    (trimmedApiKey ? `tenant_${(await sha256Hex(trimmedApiKey)).slice(0, 12)}` : "default");
  if (trimmedApiKey) {
    try {
      await upsertTenant(env.DB, {
        tenantId: defaultTenantId,
        name: "default",
        tmsApiKey: trimmedApiKey,
        isEval: false,
        sessionSecret: env.SESSION_SECRET,
      });
    } catch {
      // Non-fatal: continue with existing tenant rows.
    }
  }

  const tenants = await listTenants(env.DB);
  const tenantIds = new Set<string>(tenants.map((t) => t.tenant_id));
  if (trimmedApiKey) {
    tenantIds.add(defaultTenantId);
  }

  for (const tenantId of tenantIds) {
    try {
      const apiKey = await resolveTenantApiKey(env.DB, env, tenantId);
      if (apiKey) {
        const tenantRow = tenants.find((t) => t.tenant_id === tenantId);
        // Only auto-poll non-eval tenants during scheduled cron ticks.
        if (!tenantRow || tenantRow.is_eval === 0) {
          polls.push(
            await pollNdrFeed({
              db: env.DB,
              env,
              tenantId,
              apiKey,
              maxPages: opts?.maxPages ?? 5,
            }),
          );
        }

        const tms = new TmsClient({
          baseUrl: env.TMS_BASE_URL,
          apiKey,
          db: env.DB,
        });
        const retryRes = await retryPendingWrites(env.DB, tms, tenantId, 20);
        retries.push({
          tenantId,
          processed: retryRes.processed,
          confirmed: retryRes.confirmed,
          needsRetry: retryRes.needsRetry,
        });
      }

      sweeps.push(
        await sweepReminders({
          db: env.DB,
          env,
          tenantId,
          nowMs: opts?.nowMs,
          formatReminder: opts?.formatReminder,
        }),
      );
    } catch {
      // Keep cron resilient across tenants without logging secrets or PII.
    }
  }

  return {
    tenantsProcessed: tenantIds.size,
    polls,
    retries,
    sweeps,
  };
}

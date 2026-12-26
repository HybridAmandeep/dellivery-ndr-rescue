// Background polling, single-reminder / escalation sweep, and scheduled cron runner.

import type { SupportedLanguage } from "../../../shared/contracts";
import type { Env } from "../env";
import { redactPii, sha256Hex } from "../db/crypto";
import {
  appendMessage,
  appendTimelineEvent,
  claimTenantPollSlot,
  getShipmentById,
  listTenants,
  resolveTenantApiKey,
  updateConversation,
  updateShipment,
  updateTenantPollCursor,
  upsertShipmentEvent,
  upsertTenant,
  type ConversationRow,
  type ShipmentRow,
  type TenantRow,
} from "../db/repo";
import { TmsClient } from "../tms/client";
import { retryPendingWrites } from "../tms/outbox";

import { sendTwilioWhatsAppMessage } from "../features/messaging-adapters";

export interface PollNdrResult {
  tenantId: string;
  pagesFetched: number;
  fetched: number;
  inserted: number;
  updated: number;
  skipped: number;
  nextCursor: number;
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
  pollsSkippedInterval: number;
  retries: Array<{ tenantId: string; processed: number; confirmed: number; needsRetry: number }>;
  sweeps: SweepRemindersResult[];
}

const DEFAULT_POLL_INTERVAL_MINUTES = 10;
const DEFAULT_SCHEDULED_MAX_PAGES = 3;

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
  startPage?: number;
  includePage1?: boolean;
  stampLastPolledAt?: boolean;
  fetchFn?: typeof fetch;
  sleepFn?: (ms: number) => Promise<void>;
}): Promise<PollNdrResult> {
  const maxPages = Math.max(1, opts.maxPages ?? 10);
  const startPage = Math.max(1, Math.floor(opts.startPage ?? 1));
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
  let updated = 0;
  let skipped = 0;
  const errors: string[] = [];

  // Build page queue: when rotating through a large backlog (startPage > 1),
  // optionally check page 1 first so brand-new NDRs stay within the 30-min contact target.
  const queue: number[] = [];
  if (opts.includePage1 && startPage > 1) {
    queue.push(1);
  }
  queue.push(startPage);

  const visited = new Set<number>();
  let nextCursor = startPage;
  let reachedEnd = false;

  while (queue.length > 0 && pagesFetched < maxPages) {
    const page = queue.shift()!;
    if (visited.has(page)) continue;
    visited.add(page);

    try {
      const resp = await tms.listOpenNdrs({ status: "open", page, perPage: 50 });
      pagesFetched += 1;
      const items = Array.isArray(resp.data) ? resp.data : [];

      for (const event of items) {
        if (!event || !event.ndr_id || !event.awb) continue;
        fetched += 1;
        const { id: shipmentId, inserted: wasInserted, updated: wasUpdated } =
          await upsertShipmentEvent(opts.db, opts.tenantId, event);
        if (wasInserted) {
          inserted += 1;
          await appendTimelineEvent(opts.db, {
            tenantId: opts.tenantId,
            shipmentId,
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
        } else if (wasUpdated) {
          updated += 1;
        } else {
          skipped += 1;
        }
      }

      const nextPage =
        typeof resp.next_page === "number" && resp.next_page > page ? resp.next_page : null;

      if (page === 1 && opts.includePage1 && startPage > 1) {
        // After refreshing page 1, continue rotating from startPage without overwriting cursor.
        if (nextPage === null) {
          reachedEnd = true;
          break;
        }
      } else if (nextPage === null) {
        reachedEnd = true;
        nextCursor = 1;
        break;
      } else {
        nextCursor = nextPage;
        if (!visited.has(nextPage) && pagesFetched < maxPages) {
          queue.push(nextPage);
        }
      }
    } catch (err) {
      errors.push(redactPii(err instanceof Error ? err.message : String(err)));
      break;
    }
  }

  if (reachedEnd) {
    nextCursor = 1;
  }

  // Only write cursor to D1 when it actually changes (or caller explicitly wants last_polled_at stamped).
  if (opts.stampLastPolledAt) {
    await updateTenantPollCursor(opts.db, opts.tenantId, nextCursor, new Date().toISOString());
  } else if (nextCursor !== startPage) {
    await updateTenantPollCursor(opts.db, opts.tenantId, nextCursor);
  }

  return {
    tenantId: opts.tenantId,
    pagesFetched,
    fetched,
    inserted,
    updated,
    skipped,
    nextCursor,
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

    // Optional WhatsApp delivery of the same reminder (Twilio sandbox).
    // Config-gated inside the adapter: no secrets = no-op. Fail-safe:
    // a WhatsApp failure must never break the reminder sweep.
    try {
      const digits = shipment.customer_phone.replace(/\D/g, "");
      const toE164 =
        digits.length === 10
          ? `+91${digits}`
          : digits.length === 12 && digits.startsWith("91")
            ? `+${digits}`
            : "";
      if (toE164) {
        await sendTwilioWhatsAppMessage(opts.env, toE164, text);
      }
    } catch {
      // Non-fatal: web-chat reminder already stored above.
    }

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
    pollIntervalMinutes?: number;
    fetchFn?: typeof fetch;
    sleepFn?: (ms: number) => Promise<void>;
    formatReminder?: (args: {
      conversation: ConversationRow;
      shipment: ShipmentRow;
      language: SupportedLanguage;
    }) => string;
  },
): Promise<ScheduledTickResult> {
  const nowMs = opts?.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const parsedPollMin = Number(
    opts?.pollIntervalMinutes ?? env.POLL_INTERVAL_MINUTES ?? DEFAULT_POLL_INTERVAL_MINUTES,
  );
  const pollIntervalMin =
    Number.isFinite(parsedPollMin) && parsedPollMin >= 0
      ? parsedPollMin
      : DEFAULT_POLL_INTERVAL_MINUTES;
  const pollCutoffIso = new Date(nowMs - pollIntervalMin * 60_000).toISOString();

  const parsedMaxPages = Number(
    opts?.maxPages ?? env.POLL_MAX_PAGES ?? DEFAULT_SCHEDULED_MAX_PAGES,
  );
  const maxPages =
    Number.isFinite(parsedMaxPages) && parsedMaxPages >= 1
      ? Math.floor(parsedMaxPages)
      : DEFAULT_SCHEDULED_MAX_PAGES;

  const polls: PollNdrResult[] = [];
  let pollsSkippedInterval = 0;
  const retries: Array<{
    tenantId: string;
    processed: number;
    confirmed: number;
    needsRetry: number;
  }> = [];
  const sweeps: SweepRemindersResult[] = [];

  const tenants = await listTenants(env.DB);
  const tenantMap = new Map<string, TenantRow>(tenants.map((t) => [t.tenant_id, t]));

  const trimmedApiKey = env.TMS_API_KEY?.trim();
  if (trimmedApiKey) {
    const keyHash = await sha256Hex(trimmedApiKey);
    const defaultTenantId =
      env.TMS_TENANT_ID?.trim() || `tenant_${keyHash.slice(0, 12)}`;
    const existingDefault = tenantMap.get(defaultTenantId);
    // Avoid any D1 tenant write when the default tenant already matches the configured key.
    if (
      !existingDefault ||
      existingDefault.tms_api_key_hash !== keyHash ||
      existingDefault.is_eval !== 0
    ) {
      try {
        const upserted = await upsertTenant(env.DB, {
          tenantId: defaultTenantId,
          name: "default",
          tmsApiKey: trimmedApiKey,
          tmsApiKeyHash: keyHash,
          isEval: false,
          sessionSecret: env.SESSION_SECRET,
        });
        tenantMap.set(defaultTenantId, upserted);
      } catch {
        // Non-fatal: continue with existing tenant rows.
      }
    }
  }

  for (const [tenantId, tenantRow] of tenantMap.entries()) {
    try {
      const apiKey = await resolveTenantApiKey(env.DB, env, tenantId, tenantRow);
      if (apiKey) {
        // Only auto-poll non-eval tenants on the bounded polling cadence (separate from 2-min reminder/outbox sweep).
        if (tenantRow.is_eval === 0) {
          const isDueForPoll =
            pollIntervalMin === 0 ||
            !tenantRow.last_polled_at ||
            tenantRow.last_polled_at <= pollCutoffIso;

          if (!isDueForPoll) {
            pollsSkippedInterval += 1;
          } else {
            // Atomic claim prevents overlapping polls across concurrent Worker isolates.
            const claimed =
              pollIntervalMin === 0 ||
              (await claimTenantPollSlot(env.DB, tenantId, nowIso, pollCutoffIso));
            if (claimed) {
              polls.push(
                await pollNdrFeed({
                  db: env.DB,
                  env,
                  tenantId,
                  apiKey,
                  maxPages,
                  startPage: tenantRow.last_poll_page || 1,
                  includePage1: true,
                  stampLastPolledAt: false,
                  fetchFn: opts?.fetchFn,
                  sleepFn: opts?.sleepFn,
                }),
              );
            } else {
              pollsSkippedInterval += 1;
            }
          }
        }

        const tms = new TmsClient({
          baseUrl: env.TMS_BASE_URL,
          apiKey,
          db: env.DB,
          fetchFn: opts?.fetchFn,
          sleepFn: opts?.sleepFn,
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
          nowMs,
          formatReminder: opts?.formatReminder,
        }),
      );
    } catch {
      // Keep cron resilient across tenants without logging secrets or PII.
    }
  }

  return {
    tenantsProcessed: tenantMap.size,
    polls,
    pollsSkippedInterval,
    retries,
    sweeps,
  };
}

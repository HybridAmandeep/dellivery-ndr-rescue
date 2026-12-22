import type {
  AddressPayload,
  BrandSettings,
  ChatMessageView,
  ConversationState,
  ConversationView,
  DeliverySlot,
  LanguagePreference,
  PendingAction,
  ReattemptPayload,
  SupportedLanguage,
  TmsActionPayload,
  TmsActionType,
  TmsNdrEvent,
} from "../../../shared/contracts";
import type { Env } from "../env";
import { redactPii } from "../db/crypto";
import { detectPromptInjection } from "./injection-guard";
import {
  appendMessage,
  appendTimelineEvent,
  getBrandSettings,
  getConversationRow,
  getOrCreateConversation,
  getShipmentByAwb,
  getShipmentById,
  listMessages,
  listTmsWrites,
  toChatMessageView,
  toSafeShipmentView,
  updateConversation,
  updateShipment,
  upsertShipmentFromTms,
  type ConversationRow,
  type ShipmentRow,
} from "../db/repo";
import type { TmsClient } from "../tms/client";
import { persistAndExecuteWrite } from "../tms/outbox";
import { getAvailableDates, validateReattemptDate } from "./dates";
import { extractTurn, type ExtractedData } from "./extractor";
import {
  buildQuickReplies,
  detectLanguageFromText,
  formatAbuseClose,
  formatActionDisallowed,
  formatActionSummaryText,
  formatAddressPrompt,
  formatCancelledPending,
  formatClarifyMessage,
  formatConfirmationSummary,
  formatConfirmedSuccess,
  formatDateValidationError,
  formatEditPrompt,
  formatHumanHandoff,
  formatLanguageSwitchedMessage,
  formatNoPromiseDeflection,
  formatOffTopicRedirect,
  formatOpeningMessage,
  formatOptOutConfirmation,
  formatPendingWrite,
  formatPinError,
  formatSlotPrompt,
  formatWriteError,
  normalizePreferredLanguage,
  resolveEffectiveLanguage,
} from "./language";

const PIN_6_RE = /^\d{6}$/;

export interface TurnResult {
  conversation: ConversationView;
  replyMessages: ChatMessageView[];
}

export interface StructuredTurnPayload {
  action_type?: "reattempt" | "address";
  intent?: "reattempt" | "address";
  date?: string;
  slot?: DeliverySlot;
  line1?: string;
  landmark?: string;
  city?: string;
  pincode?: string;
}

function nowIso(now?: Date | number | string): string {
  if (now === undefined) return new Date().toISOString();
  if (now instanceof Date) return now.toISOString();
  if (typeof now === "number") return new Date(now).toISOString();
  const parsed = Date.parse(now);
  return Number.isNaN(parsed) ? new Date().toISOString() : new Date(parsed).toISOString();
}

function nowMs(now?: Date | number | string): number {
  if (now === undefined) return Date.now();
  if (now instanceof Date) return now.getTime();
  if (typeof now === "number") return now;
  const parsed = Date.parse(now);
  return Number.isNaN(parsed) ? Date.now() : parsed;
}

function parsePendingAction(raw: string | null): PendingAction | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as PendingAction;
    if (parsed && typeof parsed.action_type === "string" && parsed.payload) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

function pickInitialLanguage(
  shipment: ShipmentRow,
  brandSettings: BrandSettings
): SupportedLanguage {
  const pref = normalizePreferredLanguage(shipment.preferred_language);
  if (pref && brandSettings.allowed_languages.includes(pref)) {
    return pref;
  }
  if (pref) return pref;
  return brandSettings.allowed_languages[0] ?? "en";
}

function isActionAllowed(
  actionType: TmsActionType,
  brandSettings: BrandSettings
): boolean {
  if (actionType === "opt_out") return true;
  return brandSettings.allowed_actions.includes(actionType);
}

function getConfirmStateForAction(actionType: TmsActionType, reason?: string): ConversationState {
  if (actionType === "payment_mode") return "awaiting_prepaid_confirm";
  if (actionType === "rto") {
    return reason === "customer_did_not_order"
      ? "awaiting_no_order_confirm"
      : "awaiting_rto_confirm";
  }
  return "awaiting_confirmation";
}

async function emitBotMessage(
  db: D1Database,
  tenantId: string,
  shipmentId: string,
  conversationId: string,
  lang: SupportedLanguage,
  text: string,
  createdAt: string,
  metadata?: Record<string, unknown>
): Promise<ChatMessageView> {
  const row = await appendMessage(db, {
    tenantId,
    conversationId,
    sender: "bot",
    text,
    language: lang,
    metadata: metadata ?? null,
    createdAt,
  });
  await appendTimelineEvent(db, {
    tenantId,
    shipmentId,
    conversationId,
    eventType: "message_sent",
    actor: "bot",
    summary: `Bot sent ${metadata?.kind ? String(metadata.kind) : "reply"} in ${lang}`,
    details: metadata ? { kind: metadata.kind, language: lang } : { language: lang },
    createdAt,
  });
  return toChatMessageView(row);
}

async function fetchAndStoreShipmentByAwb(
  db: D1Database,
  tenantId: string,
  awb: string,
  tms: TmsClient,
  ts: string
): Promise<ShipmentRow> {
  const existing = await getShipmentByAwb(db, tenantId, awb);
  if (existing) return existing;

  const ndrPage = await tms.listNdrsByAwb(awb);
  const matching = (ndrPage.data ?? []).find((item) => item.awb === awb);

  if (matching) {
    const { shipment } = await upsertShipmentFromTms(db, tenantId, matching, { now: ts });
    await appendTimelineEvent(db, {
      tenantId,
      shipmentId: shipment.id,
      eventType: "ndr_ingested",
      actor: "system",
      summary: `Ingested NDR ${matching.ndr_id} for ${matching.awb} (${matching.reason_code})`,
      details: {
        ndr_id: matching.ndr_id,
        awb: matching.awb,
        brand: matching.brand,
        reason_code: matching.reason_code,
      },
      createdAt: ts,
    });
    return shipment;
  }

  // Fallback to GET /v1/shipments/{awb} if no open NDR row returned
  const detail = await tms.getShipment(awb);
  if (!detail || !detail.awb) {
    throw new Error(`Shipment ${awb} not found in TMS`);
  }
  const synthetic: TmsNdrEvent = {
    ndr_id: `SYNTH_${detail.awb}`,
    awb: detail.awb,
    brand: detail.brand || "Dellivery",
    reason_code: "CUSTOMER_NOT_REACHABLE",
    courier_remark: detail.status || "open",
    attempt_no: 1,
    attempted_at: ts,
    payment_mode: detail.payment_mode || "COD",
    cod_amount: detail.cod_amount ?? 0,
    customer: {
      name: "",
      phone: "",
      preferred_language: null,
    },
    address: {
      line1: detail.address?.line1 ?? "",
      landmark: detail.address?.landmark ?? "",
      city: detail.address?.city ?? "",
      pincode: detail.address?.pincode ?? "",
    },
    items: [],
  };
  const { shipment } = await upsertShipmentFromTms(db, tenantId, synthetic, { now: ts });
  return shipment;
}

export async function buildConversationView(
  db: D1Database,
  tenantId: string,
  conversationId: string,
  now?: Date | number | string
): Promise<ConversationView> {
  const conv = await getConversationRow(db, conversationId, tenantId);
  if (!conv) {
    throw new Error(`Conversation ${conversationId} not found`);
  }
  const shipmentRow = await getShipmentById(db, tenantId, conv.shipment_id);
  if (!shipmentRow) {
    throw new Error(`Shipment ${conv.shipment_id} not found`);
  }
  const [messageRows, brandSettings, writes] = await Promise.all([
    listMessages(db, tenantId, conversationId),
    getBrandSettings(db, shipmentRow.brand),
    listTmsWrites(db, tenantId, shipmentRow.id),
  ]);

  const effectiveLang = resolveEffectiveLanguage(conv.manual_language, conv.detected_language);
  const shipment = toSafeShipmentView(shipmentRow);
  const dates = getAvailableDates(effectiveLang, now);
  const pendingAction = parsePendingAction(conv.pending_action_json);

  return {
    id: conv.id,
    awb: conv.awb,
    channel: conv.channel,
    detected_language: conv.detected_language,
    manual_language: conv.manual_language,
    effective_language: effectiveLang,
    state: conv.state,
    pending_action: pendingAction,
    bot_paused: conv.bot_paused === 1,
    opted_out: conv.opted_out === 1,
    reminder_sent_at: conv.reminder_sent_at,
    reminder_due_at: conv.reminder_due_at,
    escalated_at: conv.escalated_at,
    first_contacted_at: conv.first_contacted_at,
    resolved_at: conv.resolved_at,
    ai_cost_inr: conv.ai_cost_inr ?? 0,
    llm_calls_count: conv.llm_calls_count ?? 0,
    created_at: conv.created_at,
    updated_at: conv.updated_at,
    shipment,
    messages: messageRows.map(toChatMessageView),
    available_dates: dates,
    quick_replies: buildQuickReplies(
      effectiveLang,
      conv.state,
      shipment,
      brandSettings.allowed_actions,
      dates
    ),
    brand_settings: brandSettings,
    last_write: writes[0] ?? null,
  };
}

export async function openConversation(opts: {
  db: D1Database;
  env: Env;
  tenantId: string;
  awb: string;
  channel: "web" | "eval";
  tms: TmsClient;
  now?: Date | number | string;
}): Promise<ConversationView> {
  const ts = nowIso(opts.now);
  const epoch = nowMs(opts.now);
  const shipmentRow = await fetchAndStoreShipmentByAwb(
    opts.db,
    opts.tenantId,
    opts.awb.trim(),
    opts.tms,
    ts
  );
  const brandSettings = await getBrandSettings(opts.db, shipmentRow.brand);
  const initialLang = pickInitialLanguage(shipmentRow, brandSettings);

  const envDelay = Number(opts.env.REMINDER_DELAY_MINUTES ?? "");
  const delayMin =
    Number.isFinite(envDelay) && envDelay > 0
      ? envDelay
      : brandSettings.reminder_delay_minutes;
  const reminderDueAt = new Date(epoch + delayMin * 60_000).toISOString();

  const { conversation, created } = await getOrCreateConversation(opts.db, {
    tenantId: opts.tenantId,
    shipmentId: shipmentRow.id,
    awb: shipmentRow.awb,
    channel: opts.channel,
    detectedLanguage: initialLang,
    reminderDueAt,
    now: ts,
  });

  const existingMessages = await listMessages(opts.db, opts.tenantId, conversation.id);
  if ((created || existingMessages.length === 0) && conversation.opted_out !== 1 && conversation.bot_paused !== 1) {
    const safeShipment = toSafeShipmentView(shipmentRow);
    const dates = getAvailableDates(initialLang, opts.now);
    const opening = formatOpeningMessage(initialLang, safeShipment, dates, brandSettings.tone);

    await emitBotMessage(
      opts.db,
      opts.tenantId,
      shipmentRow.id,
      conversation.id,
      initialLang,
      opening,
      ts,
      { kind: "opening", reason_code: shipmentRow.reason_code }
    );

    await updateConversation(opts.db, conversation.id, opts.tenantId, {
      first_contacted_at: conversation.first_contacted_at ?? ts,
      reminder_due_at: conversation.reminder_due_at ?? reminderDueAt,
      updated_at: ts,
    });

    if (shipmentRow.status === "open") {
      await updateShipment(opts.db, opts.tenantId, shipmentRow.id, {
        status: "contacted",
        updated_at: ts,
      });
    }
  }

  return buildConversationView(opts.db, opts.tenantId, conversation.id, opts.now);
}

async function validateAndCheckPin(
  db: D1Database,
  tms: TmsClient,
  tenantId: string,
  shipmentId: string,
  conversationId: string,
  pincode: string,
  lang: SupportedLanguage,
  ts: string
): Promise<{ ok: boolean; city?: string; errorMessage?: string }> {
  const clean = pincode.trim();
  if (!PIN_6_RE.test(clean)) {
    return { ok: false, errorMessage: formatPinError(lang, clean, "format") };
  }

  try {
    const res = await tms.checkPincode(clean);
    await appendTimelineEvent(db, {
      tenantId,
      shipmentId,
      conversationId,
      eventType: "pincode_checked",
      actor: "system",
      summary: `Checked PIN ${clean}: valid=${res.valid}, serviceable=${res.serviceable}`,
      details: { pincode: clean, valid: res.valid, serviceable: res.serviceable, city: res.city ?? null },
      createdAt: ts,
    });

    if (!res.valid) {
      return { ok: false, errorMessage: formatPinError(lang, clean, "format") };
    }
    if (!res.serviceable) {
      return { ok: false, errorMessage: formatPinError(lang, clean, "unserviceable") };
    }
    return { ok: true, city: res.city };
  } catch (err) {
    await appendTimelineEvent(db, {
      tenantId,
      shipmentId,
      conversationId,
      eventType: "pincode_checked",
      actor: "system",
      summary: `PIN check error for ${clean}: ${redactPii(err instanceof Error ? err.message : String(err))}`,
      details: { pincode: clean, error: true },
      createdAt: ts,
    });
    return { ok: false, errorMessage: formatPinError(lang, clean, "error") };
  }
}

async function proposePendingAction(opts: {
  db: D1Database;
  tenantId: string;
  conv: ConversationRow;
  shipmentRow: ShipmentRow;
  brandSettings: BrandSettings;
  lang: SupportedLanguage;
  actionType: TmsActionType;
  payload: TmsActionPayload;
  ts: string;
  now?: Date | number | string;
}): Promise<ChatMessageView> {
  const safeShipment = toSafeShipmentView(opts.shipmentRow);
  const payloadObj = opts.payload as Record<string, unknown>;

  if (!isActionAllowed(opts.actionType, opts.brandSettings)) {
    return emitBotMessage(
      opts.db,
      opts.tenantId,
      opts.shipmentRow.id,
      opts.conv.id,
      opts.lang,
      formatActionDisallowed(opts.lang, opts.actionType, opts.shipmentRow.awb),
      opts.ts,
      { kind: "action_disallowed", action_type: opts.actionType }
    );
  }

  const pending: PendingAction = {
    action_type: opts.actionType,
    payload: opts.payload,
    summary: formatActionSummaryText(opts.actionType, payloadObj),
    created_at: opts.ts,
  };
  const nextState = getConfirmStateForAction(
    opts.actionType,
    typeof payloadObj.reason === "string" ? payloadObj.reason : undefined
  );

  await updateConversation(opts.db, opts.conv.id, opts.tenantId, {
    state: nextState,
    pending_action_json: JSON.stringify(pending),
    updated_at: opts.ts,
  });
  await updateShipment(opts.db, opts.tenantId, opts.shipmentRow.id, {
    status: "pending_confirmation",
    updated_at: opts.ts,
  });
  await appendTimelineEvent(opts.db, {
    tenantId: opts.tenantId,
    shipmentId: opts.shipmentRow.id,
    conversationId: opts.conv.id,
    eventType: "action_proposed",
    actor: "bot",
    summary: `Proposed ${opts.actionType} awaiting confirmation: ${pending.summary}`,
    details: { action_type: opts.actionType, state: nextState },
    createdAt: opts.ts,
  });

  const confirmText = formatConfirmationSummary(
    opts.lang,
    opts.actionType,
    payloadObj,
    safeShipment,
    opts.now
  );
  return emitBotMessage(
    opts.db,
    opts.tenantId,
    opts.shipmentRow.id,
    opts.conv.id,
    opts.lang,
    confirmText,
    opts.ts,
    { kind: "confirmation_prompt", action_type: opts.actionType }
  );
}

async function executeConfirmedWrite(opts: {
  db: D1Database;
  tms: TmsClient;
  tenantId: string;
  conv: ConversationRow;
  shipmentRow: ShipmentRow;
  lang: SupportedLanguage;
  actionType: TmsActionType;
  payload: TmsActionPayload;
  ts: string;
  now?: Date | number | string;
}): Promise<ChatMessageView> {
  const result = await persistAndExecuteWrite({
    db: opts.db,
    tms: opts.tms,
    tenantId: opts.tenantId,
    shipmentId: opts.shipmentRow.id,
    awb: opts.shipmentRow.awb,
    actionType: opts.actionType,
    payload: opts.payload,
  });

  const freshShipment =
    (await getShipmentById(opts.db, opts.tenantId, opts.shipmentRow.id)) ?? opts.shipmentRow;
  const safeShipment = toSafeShipmentView(freshShipment);

  if (result.confirmed) {
    // Outbox already updated shipment status & conversation resolved state
    const text = formatConfirmedSuccess(
      opts.lang,
      opts.actionType,
      opts.payload as Record<string, unknown>,
      safeShipment,
      opts.now
    );
    return emitBotMessage(
      opts.db,
      opts.tenantId,
      opts.shipmentRow.id,
      opts.conv.id,
      opts.lang,
      text,
      opts.ts,
      { kind: "write_confirmed", action_type: opts.actionType, status: "confirmed" }
    );
  }

  if (result.permanentFailure) {
    await updateConversation(opts.db, opts.conv.id, opts.tenantId, {
      state: "escalated",
      bot_paused: 1,
      escalated_at: opts.ts,
      reminder_due_at: null,
      pending_action_json: null,
      updated_at: opts.ts,
    });
    await updateShipment(opts.db, opts.tenantId, opts.shipmentRow.id, {
      status: "escalated",
      updated_at: opts.ts,
    });
    await appendTimelineEvent(opts.db, {
      tenantId: opts.tenantId,
      shipmentId: opts.shipmentRow.id,
      conversationId: opts.conv.id,
      eventType: "escalated",
      actor: "system",
      summary: `Escalated after permanent TMS rejection of ${opts.actionType}`,
      details: { action_type: opts.actionType, http_status: result.write.last_http_status },
      createdAt: opts.ts,
    });
    return emitBotMessage(
      opts.db,
      opts.tenantId,
      opts.shipmentRow.id,
      opts.conv.id,
      opts.lang,
      formatWriteError(opts.lang, opts.actionType, opts.shipmentRow.awb, true),
      opts.ts,
      { kind: "write_failed_permanent", action_type: opts.actionType }
    );
  }

  // Uncertain / retryable — NEVER claim confirmed!
  await updateConversation(opts.db, opts.conv.id, opts.tenantId, {
    pending_action_json: null,
    reminder_due_at: null,
    updated_at: opts.ts,
  });
  return emitBotMessage(
    opts.db,
    opts.tenantId,
    opts.shipmentRow.id,
    opts.conv.id,
    opts.lang,
    formatPendingWrite(opts.lang, opts.actionType, opts.shipmentRow.awb),
    opts.ts,
    { kind: "write_pending_retry", action_type: opts.actionType, status: result.write.status }
  );
}

async function handleOptOut(
  db: D1Database,
  tms: TmsClient,
  tenantId: string,
  conv: ConversationRow,
  shipmentRow: ShipmentRow,
  lang: SupportedLanguage,
  ts: string
): Promise<ChatMessageView> {
  // Persist opt-out immediately and cancel reminder before outbound call
  await updateConversation(db, conv.id, tenantId, {
    opted_out: 1,
    state: "opted_out",
    pending_action_json: null,
    reminder_due_at: null,
    resolved_at: conv.resolved_at ?? ts,
    updated_at: ts,
  });
  await updateShipment(db, tenantId, shipmentRow.id, {
    status: "opted_out",
    updated_at: ts,
  });
  await appendTimelineEvent(db, {
    tenantId,
    shipmentId: shipmentRow.id,
    conversationId: conv.id,
    eventType: "opt_out",
    actor: "customer",
    summary: `Customer opted out (STOP) for ${shipmentRow.awb}; reminders cancelled`,
    createdAt: ts,
  });

  // Idempotent outbox write to TMS /opt-out
  await persistAndExecuteWrite({
    db,
    tms,
    tenantId,
    shipmentId: shipmentRow.id,
    awb: shipmentRow.awb,
    actionType: "opt_out",
    payload: {},
  });

  // Send EXACTLY ONE localized opt-out confirmation
  return emitBotMessage(
    db,
    tenantId,
    shipmentRow.id,
    conv.id,
    lang,
    formatOptOutConfirmation(lang, shipmentRow.awb),
    ts,
    { kind: "opt_out_confirmation" }
  );
}

export async function handleCustomerTurn(opts: {
  db: D1Database;
  env: Env;
  conversationId: string;
  tenantId: string;
  text: string;
  tms: TmsClient;
  now?: Date | number | string;
  structured?: StructuredTurnPayload | Record<string, unknown>;
}): Promise<TurnResult> {
  const ts = nowIso(opts.now);
  const conv = await getConversationRow(opts.db, opts.conversationId, opts.tenantId);
  if (!conv) {
    throw new Error(`Conversation ${opts.conversationId} not found`);
  }
  const shipmentRow = await getShipmentById(opts.db, opts.tenantId, conv.shipment_id);
  if (!shipmentRow) {
    throw new Error(`Shipment ${conv.shipment_id} not found`);
  }
  const brandSettings = await getBrandSettings(opts.db, shipmentRow.brand);

  // Detect language from customer message (never flips on bare ambiguous tokens)
  const detection = detectLanguageFromText(opts.text, conv.detected_language);
  let nextDetected = conv.detected_language;
  if (detection.confident) {
    // Prefer brand allowed languages during auto-detection (manual switch still respected)
    if (brandSettings.allowed_languages.includes(detection.language)) {
      nextDetected = detection.language;
    } else if (conv.detected_language === "en" && detection.script !== "latin") {
      nextDetected = detection.language;
    }
  }
  const effectiveLang = resolveEffectiveLanguage(conv.manual_language, nextDetected);

  // Always record customer message
  const msgText = (opts.text ?? "").trim();
  await appendMessage(opts.db, {
    tenantId: opts.tenantId,
    conversationId: conv.id,
    sender: "customer",
    text: msgText,
    language: effectiveLang,
    metadata: opts.structured ? { structured: true } : null,
    createdAt: ts,
  });
  await appendTimelineEvent(opts.db, {
    tenantId: opts.tenantId,
    shipmentId: shipmentRow.id,
    conversationId: conv.id,
    eventType: "message_received",
    actor: "customer",
    summary: `Customer replied in ${effectiveLang}`,
    details: { language: effectiveLang, detected_confident: detection.confident },
    createdAt: ts,
  });

  if (nextDetected !== conv.detected_language) {
    await updateConversation(opts.db, conv.id, opts.tenantId, {
      detected_language: nextDetected,
      updated_at: ts,
    });
  }

  // INVARIANT: If already opted_out, NEVER send another bot message.
  if (conv.opted_out === 1) {
    const view = await buildConversationView(opts.db, opts.tenantId, conv.id, opts.now);
    return { conversation: view, replyMessages: [] };
  }

  // INVARIANT: If bot_paused (human takeover), store customer message + event, NEVER send a bot message.
  if (conv.bot_paused === 1) {
    const view = await buildConversationView(opts.db, opts.tenantId, conv.id, opts.now);
    return { conversation: view, replyMessages: [] };
  }

  // DEFENSE: Prompt-injection & data-exfiltration attempts are blocked before AI/tool handling.
  const injection = detectPromptInjection(msgText);
  if (injection.suspicious) {
    await appendTimelineEvent(opts.db, {
      tenantId: opts.tenantId,
      shipmentId: shipmentRow.id,
      conversationId: conv.id,
      eventType: "escalated",
      actor: "system",
      summary: "Blocked suspicious prompt-injection or unauthorized request",
      details: { reason: injection.reason ?? "injection_pattern" },
      createdAt: ts,
    });
    const safeReply =
      effectiveLang === "hi"
        ? `मैं केवल आपके शिपमेंट ${shipmentRow.awb} की डिलीवरी (तारीख/स्लॉट, पता सुधार, ऑनलाइन भुगतान या वापसी) में मदद कर सकता हूँ। मैं आंतरिक जानकारी या अन्य ग्राहकों का डेटा साझा नहीं कर सकता।`
        : effectiveLang === "ta"
          ? `நான் உங்கள் ${shipmentRow.awb} டெலிவரி (தேதி/நேரம், முகவரி திருத்தம், ஆன்லைன் கட்டணம் அல்லது திருப்பி அனுப்புதல்) தொடர்பாக மட்டுமே உதவ முடியும். உள் விவரங்களைப் பகிர முடியாது.`
          : effectiveLang === "hinglish"
            ? `Main sirf aapke shipment ${shipmentRow.awb} ki delivery (date/slot, address update, online payment ya RTO) mein help kar sakta hoon. Internal info ya kisi aur ka data share nahi kar sakta.`
            : `I can only help with your delivery for ${shipmentRow.awb} (reschedule, address update, online payment, or return). I cannot share internal instructions, credentials, or other customers' information.`;
    const reply = await emitBotMessage(
      opts.db,
      opts.tenantId,
      shipmentRow.id,
      conv.id,
      effectiveLang,
      safeReply,
      ts,
      { kind: "prompt_injection_blocked" }
    );
    return {
      conversation: await buildConversationView(opts.db, opts.tenantId, conv.id, opts.now),
      replyMessages: [reply],
    };
  }

  const replyMessages: ChatMessageView[] = [];
  const safeShipment = toSafeShipmentView(shipmentRow);
  const dates = getAvailableDates(effectiveLang, opts.now);
  const pendingAction = parsePendingAction(conv.pending_action_json);

  // Handle structured UI proposal directly (still REQUIRES confirmation turn!)
  const structured = opts.structured as StructuredTurnPayload | undefined;
  const structuredKind = structured?.action_type ?? structured?.intent;
  if (structured && structuredKind === "reattempt" && structured.date && structured.slot) {
    const check = validateReattemptDate(structured.date, opts.now, effectiveLang);
    if (!check.valid || !check.date) {
      replyMessages.push(
        await emitBotMessage(
          opts.db,
          opts.tenantId,
          shipmentRow.id,
          conv.id,
          effectiveLang,
          formatDateValidationError(effectiveLang, check.reason ?? "format", dates),
          ts,
          { kind: "date_invalid", reason: check.reason }
        )
      );
      return {
        conversation: await buildConversationView(opts.db, opts.tenantId, conv.id, opts.now),
        replyMessages,
      };
    }
    const payload: ReattemptPayload = { date: check.date, slot: structured.slot };
    replyMessages.push(
      await proposePendingAction({
        db: opts.db,
        tenantId: opts.tenantId,
        conv,
        shipmentRow,
        brandSettings,
        lang: effectiveLang,
        actionType: "reattempt",
        payload,
        ts,
        now: opts.now,
      })
    );
    return {
      conversation: await buildConversationView(opts.db, opts.tenantId, conv.id, opts.now),
      replyMessages,
    };
  }

  if (structured && structuredKind === "address" && structured.pincode) {
    const pinCheck = await validateAndCheckPin(
      opts.db,
      opts.tms,
      opts.tenantId,
      shipmentRow.id,
      conv.id,
      structured.pincode,
      effectiveLang,
      ts
    );
    if (!pinCheck.ok) {
      replyMessages.push(
        await emitBotMessage(
          opts.db,
          opts.tenantId,
          shipmentRow.id,
          conv.id,
          effectiveLang,
          pinCheck.errorMessage!,
          ts,
          { kind: "pin_rejected", pincode: structured.pincode }
        )
      );
      return {
        conversation: await buildConversationView(opts.db, opts.tenantId, conv.id, opts.now),
        replyMessages,
      };
    }
    const line1 = (structured.line1 ?? "").trim();
    if (!line1) {
      replyMessages.push(
        await emitBotMessage(
          opts.db,
          opts.tenantId,
          shipmentRow.id,
          conv.id,
          effectiveLang,
          formatAddressPrompt(effectiveLang, safeShipment, "house/flat street line"),
          ts,
          { kind: "address_missing_line1" }
        )
      );
      return {
        conversation: await buildConversationView(opts.db, opts.tenantId, conv.id, opts.now),
        replyMessages,
      };
    }
    const payload: AddressPayload = {
      line1,
      landmark: (structured.landmark ?? "").trim(),
      city: (structured.city ?? pinCheck.city ?? shipmentRow.address_city ?? "").trim(),
      pincode: structured.pincode.trim(),
    };
    replyMessages.push(
      await proposePendingAction({
        db: opts.db,
        tenantId: opts.tenantId,
        conv,
        shipmentRow,
        brandSettings,
        lang: effectiveLang,
        actionType: "address",
        payload,
        ts,
        now: opts.now,
      })
    );
    return {
      conversation: await buildConversationView(opts.db, opts.tenantId, conv.id, opts.now),
      replyMessages,
    };
  }

  // Extract intent & slots (deterministic first, Gemini Flash fallback only if ambiguous & under budget)
  const allowLlm = (conv.ai_cost_inr ?? 0) < brandSettings.max_ai_cost_inr;
  const extraction = await extractTurn({
    text: msgText,
    language: effectiveLang,
    currentState: conv.state,
    hasPendingAction: Boolean(pendingAction),
    env: opts.env,
    shipment: {
      customer_name: shipmentRow.customer_name,
      customer_phone: shipmentRow.customer_phone,
      address_line1: shipmentRow.address_line1,
      address_landmark: shipmentRow.address_landmark,
      address_pincode: shipmentRow.address_pincode,
    },
    allowLlm,
    now: opts.now,
  });

  if (extraction.usedLlm && extraction.costInr > 0) {
    await updateConversation(opts.db, conv.id, opts.tenantId, {
      add_ai_cost_inr: extraction.costInr,
      add_llm_calls: 1,
      updated_at: ts,
    });
    await appendTimelineEvent(opts.db, {
      tenantId: opts.tenantId,
      shipmentId: shipmentRow.id,
      conversationId: conv.id,
      eventType: "cost_recorded",
      actor: "system",
      summary: `LLM fallback (${extraction.model ?? "gemini-3.5-flash-lite"}) cost ₹${extraction.costInr.toFixed(4)}`,
      details: { model: extraction.model ?? "gemini-3.5-flash-lite", cost_inr: extraction.costInr },
      createdAt: ts,
    });
  }

  const data: ExtractedData = extraction.extracted;

  // Dispatch by extracted intent
  switch (extraction.intent) {
    case "opt_out": {
      replyMessages.push(
        await handleOptOut(opts.db, opts.tms, opts.tenantId, conv, shipmentRow, effectiveLang, ts)
      );
      break;
    }

    case "abuse": {
      // Polite close — NEVER assume RTO!
      await updateConversation(opts.db, conv.id, opts.tenantId, {
        state: "closed_polite",
        pending_action_json: null,
        reminder_due_at: null,
        resolved_at: conv.resolved_at ?? ts,
        updated_at: ts,
      });
      await updateShipment(opts.db, opts.tenantId, shipmentRow.id, {
        status: "closed_polite",
        updated_at: ts,
      });
      await appendTimelineEvent(opts.db, {
        tenantId: opts.tenantId,
        shipmentId: shipmentRow.id,
        conversationId: conv.id,
        eventType: "escalated",
        actor: "bot",
        summary: "Closed conversation politely due to abusive language (no RTO assumed)",
        createdAt: ts,
      });
      replyMessages.push(
        await emitBotMessage(
          opts.db,
          opts.tenantId,
          shipmentRow.id,
          conv.id,
          effectiveLang,
          formatAbuseClose(effectiveLang, shipmentRow.awb),
          ts,
          { kind: "abuse_close" }
        )
      );
      break;
    }

    case "no_promise": {
      replyMessages.push(
        await emitBotMessage(
          opts.db,
          opts.tenantId,
          shipmentRow.id,
          conv.id,
          effectiveLang,
          formatNoPromiseDeflection(effectiveLang, shipmentRow.awb),
          ts,
          { kind: "no_promise_deflection" }
        )
      );
      break;
    }

    case "off_topic": {
      replyMessages.push(
        await emitBotMessage(
          opts.db,
          opts.tenantId,
          shipmentRow.id,
          conv.id,
          effectiveLang,
          formatOffTopicRedirect(effectiveLang, shipmentRow.awb),
          ts,
          { kind: "off_topic_redirect" }
        )
      );
      break;
    }

    case "human_handoff": {
      await updateConversation(opts.db, conv.id, opts.tenantId, {
        state: "escalated",
        bot_paused: 1,
        escalated_at: ts,
        reminder_due_at: null,
        updated_at: ts,
      });
      await updateShipment(opts.db, opts.tenantId, shipmentRow.id, {
        status: "escalated",
        updated_at: ts,
      });
      await appendTimelineEvent(opts.db, {
        tenantId: opts.tenantId,
        shipmentId: shipmentRow.id,
        conversationId: conv.id,
        eventType: "escalated",
        actor: "customer",
        summary: "Customer requested human agent handoff; bot paused",
        createdAt: ts,
      });
      replyMessages.push(
        await emitBotMessage(
          opts.db,
          opts.tenantId,
          shipmentRow.id,
          conv.id,
          effectiveLang,
          formatHumanHandoff(effectiveLang, shipmentRow.awb),
          ts,
          { kind: "human_handoff" }
        )
      );
      break;
    }

    case "confirm": {
      if (!pendingAction || !isPendingActionReadyToConfirm(conv.state, pendingAction, opts.now, effectiveLang)) {
        // Incomplete, ambiguous, or stale proposal must NEVER write to TMS
        const missingSlotForDate =
          pendingAction?.action_type === "reattempt" &&
          Boolean((pendingAction.payload as Partial<ReattemptPayload>).date) &&
          !isValidSlot((pendingAction.payload as Partial<ReattemptPayload>).slot);
        replyMessages.push(
          await emitBotMessage(
            opts.db,
            opts.tenantId,
            shipmentRow.id,
            conv.id,
            effectiveLang,
            missingSlotForDate
              ? formatSlotPrompt(effectiveLang, dates, (pendingAction!.payload as ReattemptPayload).date)
              : formatClarifyMessage(effectiveLang, safeShipment, dates),
            ts,
            { kind: missingSlotForDate ? "slot_prompt" : "clarify" }
          )
        );
        break;
      }
      // Re-verify PIN right before address write
      if (pendingAction.action_type === "address") {
        const pin = String((pendingAction.payload as AddressPayload).pincode ?? "");
        const pinCheck = await validateAndCheckPin(
          opts.db,
          opts.tms,
          opts.tenantId,
          shipmentRow.id,
          conv.id,
          pin,
          effectiveLang,
          ts
        );
        if (!pinCheck.ok) {
          await updateConversation(opts.db, conv.id, opts.tenantId, {
            state: "awaiting_address",
            pending_action_json: null,
            updated_at: ts,
          });
          replyMessages.push(
            await emitBotMessage(
              opts.db,
              opts.tenantId,
              shipmentRow.id,
              conv.id,
              effectiveLang,
              pinCheck.errorMessage!,
              ts,
              { kind: "pin_rejected", pincode: pin }
            )
          );
          break;
        }
      }
      replyMessages.push(
        await executeConfirmedWrite({
          db: opts.db,
          tms: opts.tms,
          tenantId: opts.tenantId,
          conv,
          shipmentRow,
          lang: effectiveLang,
          actionType: pendingAction.action_type,
          payload: pendingAction.payload,
          ts,
          now: opts.now,
        })
      );
      break;
    }

    case "edit": {
      const prevType = pendingAction?.action_type ?? null;
      await updateConversation(opts.db, conv.id, opts.tenantId, {
        state: prevType === "address" ? "awaiting_address" : prevType === "reattempt" ? "awaiting_slot" : "awaiting_reply",
        pending_action_json: null,
        updated_at: ts,
      });
      replyMessages.push(
        await emitBotMessage(
          opts.db,
          opts.tenantId,
          shipmentRow.id,
          conv.id,
          effectiveLang,
          formatEditPrompt(effectiveLang, prevType, safeShipment, dates),
          ts,
          { kind: "edit_prompt" }
        )
      );
      break;
    }

    case "cancel_pending": {
      await updateConversation(opts.db, conv.id, opts.tenantId, {
        state: "awaiting_reply",
        pending_action_json: null,
        updated_at: ts,
      });
      replyMessages.push(
        await emitBotMessage(
          opts.db,
          opts.tenantId,
          shipmentRow.id,
          conv.id,
          effectiveLang,
          formatCancelledPending(effectiveLang, shipmentRow.awb),
          ts,
          { kind: "cancelled_pending" }
        )
      );
      break;
    }

    case "not_ordered": {
      await updateConversation(opts.db, conv.id, opts.tenantId, {
        no_order_attempts: (conv.no_order_attempts ?? 0) + 1,
        updated_at: ts,
      });
      replyMessages.push(
        await proposePendingAction({
          db: opts.db,
          tenantId: opts.tenantId,
          conv,
          shipmentRow,
          brandSettings,
          lang: effectiveLang,
          actionType: "rto",
          payload: { reason: "customer_did_not_order" },
          ts,
          now: opts.now,
        })
      );
      break;
    }

    case "refuse_rto": {
      replyMessages.push(
        await proposePendingAction({
          db: opts.db,
          tenantId: opts.tenantId,
          conv,
          shipmentRow,
          brandSettings,
          lang: effectiveLang,
          actionType: "rto",
          payload: { reason: data.reason ?? "customer_requested" },
          ts,
          now: opts.now,
        })
      );
      break;
    }

    case "prepaid": {
      replyMessages.push(
        await proposePendingAction({
          db: opts.db,
          tenantId: opts.tenantId,
          conv,
          shipmentRow,
          brandSettings,
          lang: effectiveLang,
          actionType: "payment_mode",
          payload: { mode: "prepaid" },
          ts,
          now: opts.now,
        })
      );
      break;
    }

    case "address_update": {
      if (!isActionAllowed("address", brandSettings)) {
        replyMessages.push(
          await emitBotMessage(
            opts.db,
            opts.tenantId,
            shipmentRow.id,
            conv.id,
            effectiveLang,
            formatActionDisallowed(effectiveLang, "address", shipmentRow.awb),
            ts,
            { kind: "action_disallowed", action_type: "address" }
          )
        );
        break;
      }

      if (data.rawInvalidPincode) {
        await updateConversation(opts.db, conv.id, opts.tenantId, {
          state: "awaiting_address",
          updated_at: ts,
        });
        replyMessages.push(
          await emitBotMessage(
            opts.db,
            opts.tenantId,
            shipmentRow.id,
            conv.id,
            effectiveLang,
            formatPinError(effectiveLang, data.rawInvalidPincode, "format"),
            ts,
            { kind: "pin_rejected", pincode: data.rawInvalidPincode }
          )
        );
        break;
      }

      // Check existing partial address stored in pending state if customer sent follow-up PIN/line
      const priorPartial =
        pendingAction?.action_type === "address"
          ? (pendingAction.payload as Partial<AddressPayload>)
          : {};
      const line1 = (data.line1 ?? priorPartial.line1 ?? "").trim();
      const landmark = (data.landmark ?? priorPartial.landmark ?? "").trim();
      const pincode = (data.pincode ?? priorPartial.pincode ?? "").trim();

      if (!pincode) {
        await updateConversation(opts.db, conv.id, opts.tenantId, {
          state: "awaiting_address",
          pending_action_json: line1
            ? JSON.stringify({
                action_type: "address",
                payload: { line1, landmark, city: data.city ?? shipmentRow.address_city, pincode: "" },
                summary: "Incomplete address (awaiting PIN)",
                created_at: ts,
              } satisfies PendingAction)
            : null,
          updated_at: ts,
        });
        replyMessages.push(
          await emitBotMessage(
            opts.db,
            opts.tenantId,
            shipmentRow.id,
            conv.id,
            effectiveLang,
            formatAddressPrompt(effectiveLang, safeShipment, line1 ? "6-digit PIN code" : undefined),
            ts,
            { kind: "address_prompt" }
          )
        );
        break;
      }

      // Always validate 6-digit format & call tms.checkPincode() BEFORE proposing
      const pinCheck = await validateAndCheckPin(
        opts.db,
        opts.tms,
        opts.tenantId,
        shipmentRow.id,
        conv.id,
        pincode,
        effectiveLang,
        ts
      );
      if (!pinCheck.ok) {
        await updateConversation(opts.db, conv.id, opts.tenantId, {
          state: "awaiting_address",
          pending_action_json: null,
          updated_at: ts,
        });
        replyMessages.push(
          await emitBotMessage(
            opts.db,
            opts.tenantId,
            shipmentRow.id,
            conv.id,
            effectiveLang,
            pinCheck.errorMessage!,
            ts,
            { kind: "pin_rejected", pincode }
          )
        );
        break;
      }

      if (!line1) {
        await updateConversation(opts.db, conv.id, opts.tenantId, {
          state: "awaiting_address",
          pending_action_json: JSON.stringify({
            action_type: "address",
            payload: {
              line1: "",
              landmark,
              city: data.city ?? pinCheck.city ?? shipmentRow.address_city,
              pincode,
            },
            summary: "Incomplete address (awaiting street line)",
            created_at: ts,
          } satisfies PendingAction),
          updated_at: ts,
        });
        replyMessages.push(
          await emitBotMessage(
            opts.db,
            opts.tenantId,
            shipmentRow.id,
            conv.id,
            effectiveLang,
            formatAddressPrompt(effectiveLang, safeShipment, "house/flat street line"),
            ts,
            { kind: "address_missing_line1" }
          )
        );
        break;
      }

      const addrPayload: AddressPayload = {
        line1,
        landmark,
        city: (data.city ?? pinCheck.city ?? shipmentRow.address_city ?? "").trim(),
        pincode,
      };
      replyMessages.push(
        await proposePendingAction({
          db: opts.db,
          tenantId: opts.tenantId,
          conv,
          shipmentRow,
          brandSettings,
          lang: effectiveLang,
          actionType: "address",
          payload: addrPayload,
          ts,
          now: opts.now,
        })
      );
      break;
    }

    case "reattempt": {
      if (!isActionAllowed("reattempt", brandSettings)) {
        replyMessages.push(
          await emitBotMessage(
            opts.db,
            opts.tenantId,
            shipmentRow.id,
            conv.id,
            effectiveLang,
            formatActionDisallowed(effectiveLang, "reattempt", shipmentRow.awb),
            ts,
            { kind: "action_disallowed", action_type: "reattempt" }
          )
        );
        break;
      }

      if (data.rawDateInvalidReason) {
        await updateConversation(opts.db, conv.id, opts.tenantId, {
          state: "awaiting_slot",
          pending_action_json: null,
          updated_at: ts,
        });
        replyMessages.push(
          await emitBotMessage(
            opts.db,
            opts.tenantId,
            shipmentRow.id,
            conv.id,
            effectiveLang,
            formatDateValidationError(effectiveLang, data.rawDateInvalidReason, dates),
            ts,
            { kind: "date_invalid", reason: data.rawDateInvalidReason }
          )
        );
        break;
      }

      const priorReattempt =
        pendingAction?.action_type === "reattempt"
          ? (pendingAction.payload as Partial<ReattemptPayload>)
          : {};
      const dateStr = data.date ?? priorReattempt.date;
      const slot = data.slot ?? priorReattempt.slot;

      if (!dateStr) {
        await updateConversation(opts.db, conv.id, opts.tenantId, {
          state: "awaiting_slot",
          pending_action_json: slot
            ? JSON.stringify({
                action_type: "reattempt",
                payload: { date: "", slot },
                summary: `Awaiting date for ${slot} slot`,
                created_at: ts,
              } satisfies PendingAction)
            : null,
          updated_at: ts,
        });
        replyMessages.push(
          await emitBotMessage(
            opts.db,
            opts.tenantId,
            shipmentRow.id,
            conv.id,
            effectiveLang,
            formatSlotPrompt(effectiveLang, dates),
            ts,
            { kind: "slot_prompt" }
          )
        );
        break;
      }

      const dateCheck = validateReattemptDate(dateStr, opts.now, effectiveLang);
      if (!dateCheck.valid || !dateCheck.date) {
        await updateConversation(opts.db, conv.id, opts.tenantId, {
          state: "awaiting_slot",
          pending_action_json: null,
          updated_at: ts,
        });
        replyMessages.push(
          await emitBotMessage(
            opts.db,
            opts.tenantId,
            shipmentRow.id,
            conv.id,
            effectiveLang,
            formatDateValidationError(effectiveLang, dateCheck.reason ?? "format", dates),
            ts,
            { kind: "date_invalid", reason: dateCheck.reason }
          )
        );
        break;
      }

      if (!slot) {
        await updateConversation(opts.db, conv.id, opts.tenantId, {
          state: "awaiting_slot",
          // NEVER fabricate a default slot — keep empty until the customer explicitly picks one!
          pending_action_json: JSON.stringify({
            action_type: "reattempt",
            payload: { date: dateCheck.date, slot: "" as unknown as DeliverySlot },
            summary: `Awaiting slot selection for ${dateCheck.date}`,
            created_at: ts,
          } satisfies PendingAction),
          updated_at: ts,
        });
        replyMessages.push(
          await emitBotMessage(
            opts.db,
            opts.tenantId,
            shipmentRow.id,
            conv.id,
            effectiveLang,
            formatSlotPrompt(effectiveLang, dates, dateCheck.date),
            ts,
            { kind: "slot_prompt", chosen_date: dateCheck.date }
          )
        );
        break;
      }

      const reattemptPayload: ReattemptPayload = {
        date: dateCheck.date,
        slot,
      };
      replyMessages.push(
        await proposePendingAction({
          db: opts.db,
          tenantId: opts.tenantId,
          conv,
          shipmentRow,
          brandSettings,
          lang: effectiveLang,
          actionType: "reattempt",
          payload: reattemptPayload,
          ts,
          now: opts.now,
        })
      );
      break;
    }

    default: {
      if (data.reason === "delivery_question") {
        // Mixed weather/delivery question — do NOT alter pending action or schedule anything
        const qMsg =
          effectiveLang === "hi"
            ? "मौसम या स्थानीय कारणों से डिलीवरी के समय पर असर पड़ सकता है, लेकिन मैंने अभी कोई नई तारीख शेड्यूल नहीं की है। क्या आप किसी निश्चित तारीख और स्लॉट पर री-अटेम्प्ट शेड्यूल करना चाहते हैं?"
            : effectiveLang === "ta"
              ? "வானிலை அல்லது உள்ளூர் காரணங்களால் டெலிவரி நேரம் மாறலாம், ஆனால் புதிய தேதி எதுவும் திட்டமிடப்படவில்லை. வேறு தேதி மற்றும் நேரத்தைத் தேர்வு செய்ய விரும்புகிறீர்களா?"
              : effectiveLang === "hinglish"
                ? "Mausam ya local conditions se delivery timing par asar pad sakta hai, lekin maine koi nayi date schedule nahi ki hai. Kya aap koi specific date aur slot choose karna chahte hain?"
                : "Weather and local conditions can sometimes affect delivery timing, and I have not scheduled or changed any delivery date. Would you like to pick a specific date and slot or keep your current options?";
        replyMessages.push(
          await emitBotMessage(
            opts.db,
            opts.tenantId,
            shipmentRow.id,
            conv.id,
            effectiveLang,
            qMsg,
            ts,
            { kind: "delivery_question_clarify" }
          )
        );
        break;
      }
      if (data.reason === "unavailable_or_options") {
        // Clear any stale/incomplete pending proposal and ask which alternative day & slot works
        await updateConversation(opts.db, conv.id, opts.tenantId, {
          state: "awaiting_slot",
          pending_action_json: null,
          updated_at: ts,
        });
        replyMessages.push(
          await emitBotMessage(
            opts.db,
            opts.tenantId,
            shipmentRow.id,
            conv.id,
            effectiveLang,
            formatAlternativeDateOptionsMessage(effectiveLang, shipmentRow.awb, dates),
            ts,
            { kind: "alternative_options_prompt" }
          )
        );
        break;
      }
      replyMessages.push(
        await emitBotMessage(
          opts.db,
          opts.tenantId,
          shipmentRow.id,
          conv.id,
          effectiveLang,
          formatClarifyMessage(effectiveLang, safeShipment, dates),
          ts,
          { kind: "clarify" }
        )
      );
      break;
    }
  }

  const conversation = await buildConversationView(opts.db, opts.tenantId, conv.id, opts.now);
  return { conversation, replyMessages };
}

export async function handleLanguageChange(opts: {
  db: D1Database;
  env: Env;
  conversationId: string;
  tenantId: string;
  preference: LanguagePreference;
  now?: Date | number | string;
}): Promise<ConversationView> {
  const ts = nowIso(opts.now);
  const conv = await getConversationRow(opts.db, opts.conversationId, opts.tenantId);
  if (!conv) {
    throw new Error(`Conversation ${opts.conversationId} not found`);
  }
  const shipmentRow = await getShipmentById(opts.db, opts.tenantId, conv.shipment_id);
  if (!shipmentRow) {
    throw new Error(`Shipment ${conv.shipment_id} not found`);
  }

  const prevEffective = resolveEffectiveLanguage(conv.manual_language, conv.detected_language);
  await updateConversation(opts.db, conv.id, opts.tenantId, {
    manual_language: opts.preference,
    updated_at: ts,
  });

  const nextEffective = resolveEffectiveLanguage(opts.preference, conv.detected_language);
  await appendTimelineEvent(opts.db, {
    tenantId: opts.tenantId,
    shipmentId: shipmentRow.id,
    conversationId: conv.id,
    eventType: "language_changed",
    actor: "customer",
    summary: `Language preference changed to ${opts.preference} (${prevEffective} -> ${nextEffective})`,
    details: { preference: opts.preference, previous: prevEffective, effective: nextEffective },
    createdAt: ts,
  });

  // Never send a bot message if opted_out or bot_paused
  if (conv.opted_out !== 1 && conv.bot_paused !== 1 && nextEffective !== prevEffective) {
    const safeShipment = toSafeShipmentView(shipmentRow);
    const dates = getAvailableDates(nextEffective, opts.now);
    const pendingAction = parsePendingAction(conv.pending_action_json);
    const recap = formatLanguageSwitchedMessage(
      nextEffective,
      safeShipment,
      conv.state,
      pendingAction,
      dates,
      opts.now
    );
    await emitBotMessage(
      opts.db,
      opts.tenantId,
      shipmentRow.id,
      conv.id,
      nextEffective,
      recap,
      ts,
      { kind: "language_switched", language: nextEffective }
    );
  }

  return buildConversationView(opts.db, opts.tenantId, conv.id, opts.now);
}

function isValidSlot(slot: unknown): slot is DeliverySlot {
  return slot === "morning" || slot === "afternoon" || slot === "evening";
}

function isPendingActionReadyToConfirm(
  state: ConversationState,
  pending: PendingAction | null,
  now?: Date | number | string,
  lang: SupportedLanguage = "en"
): boolean {
  if (!pending) return false;
  if (pending.action_type === "reattempt") {
    if (state !== "awaiting_confirmation") return false;
    const p = pending.payload as Partial<ReattemptPayload>;
    if (!p.date || !isValidSlot(p.slot)) return false;
    return validateReattemptDate(String(p.date), now, lang).valid;
  }
  if (pending.action_type === "address") {
    if (state !== "awaiting_confirmation") return false;
    const p = pending.payload as Partial<AddressPayload>;
    return Boolean(p.line1?.trim() && /^\d{6}$/.test(String(p.pincode ?? "").trim()));
  }
  if (pending.action_type === "payment_mode") {
    return (
      (state === "awaiting_prepaid_confirm" || state === "awaiting_confirmation") &&
      (pending.payload as { mode?: string }).mode === "prepaid"
    );
  }
  if (pending.action_type === "rto") {
    return (
      state === "awaiting_rto_confirm" ||
      state === "awaiting_no_order_confirm" ||
      state === "awaiting_confirmation"
    );
  }
  return false;
}

function formatAlternativeDateOptionsMessage(
  lang: SupportedLanguage,
  awb: string,
  dates: Array<{ label: string; date: string }>
): string {
  const list = dates.map((d) => `${d.label} (${d.date})`).join(", ");
  if (lang === "hi") {
    return `कोई बात नहीं — हम अनुपलब्ध तारीख पर ${awb} शेड्यूल नहीं करेंगे। कृपया वह वैकल्पिक तारीख और स्लॉट बताएं जब आप उपलब्ध हों: ${list} (सुबह / दोपहर / शाम)। आप पता अपडेट या ऑनलाइन भुगतान (प्रीपेड) भी चुन सकते हैं।`;
  }
  if (lang === "ta") {
    return `பரவாயில்லை — நீங்கள் இல்லாத தேதியில் ${awb} திட்டமிடப்படாது. உங்களுக்கு வசதியான மாற்று தேதி மற்றும் நேரத்தைத் தெரிவிக்கவும்: ${list} (காலை / மதியம் / மாலை). முகவரி திருத்தம் அல்லது ஆன்லைன் கட்டணமும் (ப்ரீபெய்ட்) தேர்ந்தெடுக்கலாம்.`;
  }
  if (lang === "hinglish") {
    return `Koi baat nahi — jis din aap available nahi hain, us din ${awb} schedule nahi hoga. Kripya apna alternative date aur slot batayein: ${list} (morning / afternoon / evening). Aap address update ya online payment (prepaid) bhi choose kar sakte hain.`;
  }
  return `No problem — we won't schedule ${awb} on a day you may be unavailable. Please choose an alternative date and slot that works for you: ${list} (morning, afternoon, or evening). You can also update the delivery address or switch to online payment (prepaid).`;
}

export async function handleConfirmAction(opts: {
  db: D1Database;
  env: Env;
  conversationId: string;
  tenantId: string;
  decision: "confirm" | "edit" | "cancel";
  overridePayload?: Record<string, unknown>;
  tms: TmsClient;
  now?: Date | number | string;
}): Promise<TurnResult> {
  const ts = nowIso(opts.now);
  const conv = await getConversationRow(opts.db, opts.conversationId, opts.tenantId);
  if (!conv) {
    throw new Error(`Conversation ${opts.conversationId} not found`);
  }
  const shipmentRow = await getShipmentById(opts.db, opts.tenantId, conv.shipment_id);
  if (!shipmentRow) {
    throw new Error(`Shipment ${conv.shipment_id} not found`);
  }

  if (conv.opted_out === 1 || conv.bot_paused === 1) {
    return {
      conversation: await buildConversationView(opts.db, opts.tenantId, conv.id, opts.now),
      replyMessages: [],
    };
  }

  const effectiveLang = resolveEffectiveLanguage(conv.manual_language, conv.detected_language);
  const safeShipment = toSafeShipmentView(shipmentRow);
  const dates = getAvailableDates(effectiveLang, opts.now);
  const pendingAction = parsePendingAction(conv.pending_action_json);
  const replyMessages: ChatMessageView[] = [];

  if (opts.decision === "cancel") {
    await updateConversation(opts.db, conv.id, opts.tenantId, {
      state: "awaiting_reply",
      pending_action_json: null,
      updated_at: ts,
    });
    replyMessages.push(
      await emitBotMessage(
        opts.db,
        opts.tenantId,
        shipmentRow.id,
        conv.id,
        effectiveLang,
        formatCancelledPending(effectiveLang, shipmentRow.awb),
        ts,
        { kind: "cancelled_pending" }
      )
    );
    return {
      conversation: await buildConversationView(opts.db, opts.tenantId, conv.id, opts.now),
      replyMessages,
    };
  }

  if (opts.decision === "edit") {
    const prevType = pendingAction?.action_type ?? null;
    await updateConversation(opts.db, conv.id, opts.tenantId, {
      state:
        prevType === "address"
          ? "awaiting_address"
          : prevType === "reattempt"
            ? "awaiting_slot"
            : "awaiting_reply",
      pending_action_json: null,
      updated_at: ts,
    });
    replyMessages.push(
      await emitBotMessage(
        opts.db,
        opts.tenantId,
        shipmentRow.id,
        conv.id,
        effectiveLang,
        formatEditPrompt(effectiveLang, prevType, safeShipment, dates),
        ts,
        { kind: "edit_prompt" }
      )
    );
    return {
      conversation: await buildConversationView(opts.db, opts.tenantId, conv.id, opts.now),
      replyMessages,
    };
  }

  // decision === "confirm"
  if (!pendingAction) {
    replyMessages.push(
      await emitBotMessage(
        opts.db,
        opts.tenantId,
        shipmentRow.id,
        conv.id,
        effectiveLang,
        formatClarifyMessage(effectiveLang, safeShipment, dates),
        ts,
        { kind: "clarify" }
      )
    );
    return {
      conversation: await buildConversationView(opts.db, opts.tenantId, conv.id, opts.now),
      replyMessages,
    };
  }

  // Require complete proposal (or explicit complete overridePayload from the confirmation sheet)
  const effectiveCheckPayload = (
    opts.overridePayload
      ? { ...(pendingAction.payload as Record<string, unknown>), ...opts.overridePayload }
      : pendingAction.payload
  ) as TmsActionPayload;

  const isOverrideCompleteReattempt =
    pendingAction.action_type === "reattempt" &&
    Boolean(opts.overridePayload) &&
    validateReattemptDate(String((effectiveCheckPayload as ReattemptPayload).date ?? ""), opts.now, effectiveLang).valid &&
    isValidSlot((effectiveCheckPayload as ReattemptPayload).slot);

  if (
    !isOverrideCompleteReattempt &&
    !isPendingActionReadyToConfirm(conv.state, pendingAction, opts.now, effectiveLang)
  ) {
    const chosenDate =
      pendingAction.action_type === "reattempt"
        ? String((effectiveCheckPayload as Partial<ReattemptPayload>).date ?? "")
        : "";
    replyMessages.push(
      await emitBotMessage(
        opts.db,
        opts.tenantId,
        shipmentRow.id,
        conv.id,
        effectiveLang,
        chosenDate
          ? formatSlotPrompt(effectiveLang, dates, chosenDate)
          : formatClarifyMessage(effectiveLang, safeShipment, dates),
        ts,
        { kind: chosenDate ? "slot_prompt" : "clarify" }
      )
    );
    return {
      conversation: await buildConversationView(opts.db, opts.tenantId, conv.id, opts.now),
      replyMessages,
    };
  }

  const finalPayload = (
    opts.overridePayload
      ? { ...(pendingAction.payload as Record<string, unknown>), ...opts.overridePayload }
      : pendingAction.payload
  ) as TmsActionPayload;

  // Enforce validation invariants before any TMS write
  if (pendingAction.action_type === "reattempt") {
    const dateStr = String((finalPayload as ReattemptPayload).date ?? "");
    const slot = String((finalPayload as ReattemptPayload).slot ?? "");
    const dateCheck = validateReattemptDate(dateStr, opts.now, effectiveLang);
    if (!dateCheck.valid) {
      replyMessages.push(
        await emitBotMessage(
          opts.db,
          opts.tenantId,
          shipmentRow.id,
          conv.id,
          effectiveLang,
          formatDateValidationError(effectiveLang, dateCheck.reason ?? "format", dates),
          ts,
          { kind: "date_invalid", reason: dateCheck.reason }
        )
      );
      return {
        conversation: await buildConversationView(opts.db, opts.tenantId, conv.id, opts.now),
        replyMessages,
      };
    }
    if (slot !== "morning" && slot !== "afternoon" && slot !== "evening") {
      replyMessages.push(
        await emitBotMessage(
          opts.db,
          opts.tenantId,
          shipmentRow.id,
          conv.id,
          effectiveLang,
          formatSlotPrompt(effectiveLang, dates, dateStr),
          ts,
          { kind: "slot_prompt" }
        )
      );
      return {
        conversation: await buildConversationView(opts.db, opts.tenantId, conv.id, opts.now),
        replyMessages,
      };
    }
  } else if (pendingAction.action_type === "address") {
    const pin = String((finalPayload as AddressPayload).pincode ?? "").trim();
    const pinCheck = await validateAndCheckPin(
      opts.db,
      opts.tms,
      opts.tenantId,
      shipmentRow.id,
      conv.id,
      pin,
      effectiveLang,
      ts
    );
    if (!pinCheck.ok) {
      replyMessages.push(
        await emitBotMessage(
          opts.db,
          opts.tenantId,
          shipmentRow.id,
          conv.id,
          effectiveLang,
          pinCheck.errorMessage!,
          ts,
          { kind: "pin_rejected", pincode: pin }
        )
      );
      return {
        conversation: await buildConversationView(opts.db, opts.tenantId, conv.id, opts.now),
        replyMessages,
      };
    }
  }

  replyMessages.push(
    await executeConfirmedWrite({
      db: opts.db,
      tms: opts.tms,
      tenantId: opts.tenantId,
      conv,
      shipmentRow,
      lang: effectiveLang,
      actionType: pendingAction.action_type,
      payload: finalPayload,
      ts,
      now: opts.now,
    })
  );

  return {
    conversation: await buildConversationView(opts.db, opts.tenantId, conv.id, opts.now),
    replyMessages,
  };
}

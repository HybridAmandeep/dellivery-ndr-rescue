// Typed D1 SQLite repository helpers with strict tenant isolation.
// Zero extra dependencies; never exposes raw phone numbers or API keys in view models.

import type {
  BrandSettings,
  ChatMessageView,
  ConversationState,
  DeliverySlot,
  DemoCaseSummary,
  LanguagePreference,
  MessageSender,
  OpsKpiSummary,
  OpsQueueItem,
  SafeShipmentView,
  ShipmentItem,
  ShipmentStatus,
  SupportedLanguage,
  TimelineEventType,
  TimelineEventView,
  TmsActionType,
  TmsNdrEvent,
  TmsWriteStatus,
  TmsWriteView,
} from "../../../shared/contracts";
import type { Env } from "../env";
import { decryptSecret, encryptSecret, maskPhone, randomTokenHex, redactPii, sha256Hex } from "./crypto";

// --- Raw Database Row Types ---

export interface TenantRow {
  tenant_id: string;
  name: string;
  tms_api_key_hash: string;
  tms_api_key_enc: string | null;
  is_eval: number;
  last_poll_page: number;
  last_polled_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface ShipmentRow {
  id: string;
  tenant_id: string;
  ndr_id: string;
  awb: string;
  brand: string;
  reason_code: string;
  courier_remark: string;
  attempt_no: number;
  attempted_at: string;
  payment_mode: string;
  cod_amount: number;
  customer_name: string;
  customer_phone: string;
  preferred_language: string | null;
  address_line1: string;
  address_landmark: string;
  address_city: string;
  address_pincode: string;
  items_json: string;
  status: ShipmentStatus;
  tms_status: string;
  payment_link: string | null;
  scheduled_date: string | null;
  scheduled_slot: DeliverySlot | null;
  created_at: string;
  updated_at: string;
}

export interface ConversationRow {
  id: string;
  tenant_id: string;
  shipment_id: string;
  awb: string;
  channel: "web" | "eval";
  detected_language: SupportedLanguage;
  manual_language: LanguagePreference;
  state: ConversationState;
  pending_action_json: string | null;
  bot_paused: number;
  opted_out: number;
  reminder_sent_at: string | null;
  reminder_due_at: string | null;
  escalated_at: string | null;
  first_contacted_at: string | null;
  resolved_at: string | null;
  no_order_attempts: number;
  ai_cost_inr: number;
  llm_calls_count: number;
  created_at: string;
  updated_at: string;
}

export interface MessageRow {
  id: string;
  tenant_id: string;
  conversation_id: string;
  sender: MessageSender;
  text: string;
  language: SupportedLanguage;
  metadata_json: string | null;
  created_at: string;
}

export interface TmsWriteRow {
  id: string;
  tenant_id: string;
  shipment_id: string;
  awb: string;
  action_type: TmsActionType;
  endpoint: string;
  payload_json: string;
  idempotency_key: string;
  status: TmsWriteStatus;
  attempts: number;
  last_http_status: number | null;
  last_error: string | null;
  response_json: string | null;
  created_at: string;
  updated_at: string;
}

export interface TimelineEventRow {
  id: string;
  tenant_id: string;
  shipment_id: string;
  conversation_id: string | null;
  event_type: TimelineEventType;
  actor: "system" | "bot" | "customer" | "ops";
  summary: string;
  details_json: string | null;
  created_at: string;
}

interface BrandSettingsRow {
  brand: string;
  tone: "warm" | "concise" | "formal";
  allowed_languages_json: string;
  allowed_actions_json: string;
  max_ai_cost_inr: number;
  reminder_delay_minutes: number;
  updated_at: string;
}

export interface OpsQueueFilters {
  status?: string;
  reason_code?: string;
  language?: string;
  brand?: string;
  bot_paused?: boolean | string;
  search?: string;
  limit?: number;
}

// --- Helpers ---

const VALID_LANGUAGES = new Set<SupportedLanguage>(["en", "hinglish", "hi", "ta"]);
const DEFAULT_ALLOWED_LANGUAGES: SupportedLanguage[] = ["en", "hinglish", "hi", "ta"];
const DEFAULT_ALLOWED_ACTIONS: Array<"reattempt" | "address" | "payment_mode" | "rto"> = [
  "reattempt",
  "address",
  "payment_mode",
  "rto",
];

function nowIso(): string {
  return new Date().toISOString();
}

function makeId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, "")}`;
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function normalizeLanguageOrNull(lang: string | null | undefined): SupportedLanguage | null {
  if (!lang) return null;
  const lower = lang.trim().toLowerCase();
  if (lower === "english") return "en";
  if (lower === "hindi") return "hi";
  if (lower === "tamil") return "ta";
  if (VALID_LANGUAGES.has(lower as SupportedLanguage)) return lower as SupportedLanguage;
  return null;
}

function round(val: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(val * factor) / factor;
}

function canonicalJson(value: unknown): string {
  if (value === null || value === undefined || typeof value !== "object") {
    return JSON.stringify(value ?? null);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

function normalizeOptionalString(value: string | null | undefined): string {
  return typeof value === "string" ? value.trim() : "";
}

// --- View Mappers ---

export function toSafeShipmentView(row: ShipmentRow): SafeShipmentView {
  return {
    id: row.id,
    ndr_id: row.ndr_id,
    awb: row.awb,
    brand: row.brand,
    reason_code: row.reason_code,
    courier_remark: row.courier_remark,
    attempt_no: row.attempt_no,
    attempted_at: row.attempted_at,
    payment_mode: row.payment_mode,
    cod_amount: row.cod_amount,
    customer_name: row.customer_name,
    customer_phone_masked: maskPhone(row.customer_phone),
    preferred_language: normalizeLanguageOrNull(row.preferred_language),
    address_line1: row.address_line1,
    address_landmark: row.address_landmark,
    address_city: row.address_city,
    address_pincode: row.address_pincode,
    items: safeJsonParse<ShipmentItem[]>(row.items_json, []),
    status: row.status,
    tms_status: row.tms_status,
    payment_link: row.payment_link,
    scheduled_date: row.scheduled_date,
    scheduled_slot: row.scheduled_slot,
    updated_at: row.updated_at,
  };
}

export function toChatMessageView(row: MessageRow): ChatMessageView {
  return {
    id: row.id,
    sender: row.sender,
    text: row.text,
    language: row.language,
    created_at: row.created_at,
    metadata: safeJsonParse<Record<string, unknown> | null>(row.metadata_json, null),
  };
}

function toTmsWriteView(row: TmsWriteRow): TmsWriteView {
  return {
    id: row.id,
    action_type: row.action_type,
    endpoint: row.endpoint,
    payload: safeJsonParse<Record<string, unknown>>(row.payload_json, {}),
    idempotency_key: row.idempotency_key,
    status: row.status,
    attempts: row.attempts,
    last_http_status: row.last_http_status,
    last_error: row.last_error,
    response: safeJsonParse<Record<string, unknown> | null>(row.response_json, null),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function toTimelineEventView(row: TimelineEventRow): TimelineEventView {
  return {
    id: row.id,
    event_type: row.event_type,
    actor: row.actor,
    summary: row.summary,
    details: safeJsonParse<Record<string, unknown> | null>(row.details_json, null),
    created_at: row.created_at,
  };
}

function toBrandSettings(row: BrandSettingsRow): BrandSettings {
  return {
    brand: row.brand,
    tone: row.tone,
    allowed_languages: safeJsonParse<SupportedLanguage[]>(
      row.allowed_languages_json,
      DEFAULT_ALLOWED_LANGUAGES,
    ),
    allowed_actions: safeJsonParse<Array<"reattempt" | "address" | "payment_mode" | "rto">>(
      row.allowed_actions_json,
      DEFAULT_ALLOWED_ACTIONS,
    ),
    max_ai_cost_inr: row.max_ai_cost_inr,
    reminder_delay_minutes: row.reminder_delay_minutes,
    updated_at: row.updated_at,
  };
}

// --- Tenants ---

export async function upsertTenant(
  db: D1Database,
  input: {
    tenantId: string;
    name: string;
    tmsApiKey?: string;
    tmsApiKeyHash?: string;
    tmsApiKeyEnc?: string | null;
    isEval?: boolean;
    sessionSecret?: string;
  },
): Promise<TenantRow> {
  const now = nowIso();
  const keyHash =
    input.tmsApiKeyHash ?? (input.tmsApiKey ? await sha256Hex(input.tmsApiKey) : null);
  if (!keyHash) {
    throw new Error("upsertTenant requires either tmsApiKey or tmsApiKeyHash.");
  }
  const keyEnc =
    input.tmsApiKeyEnc !== undefined
      ? input.tmsApiKeyEnc
      : input.tmsApiKey && input.sessionSecret
        ? await encryptSecret(input.tmsApiKey, input.sessionSecret)
        : null;

  const insertRes = await db
    .prepare(
      `INSERT OR IGNORE INTO tenants (
        tenant_id, name, tms_api_key_hash, tms_api_key_enc, is_eval,
        last_poll_page, last_polled_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 1, NULL, ?, ?)`,
    )
    .bind(input.tenantId, input.name, keyHash, keyEnc, input.isEval ? 1 : 0, now, now)
    .run();

  if ((insertRes.meta?.changes ?? 0) === 0) {
    // True no-op when tenant metadata and key hash/ciphertext are unchanged.
    await db
      .prepare(
        `UPDATE tenants SET
          name = ?,
          tms_api_key_hash = ?,
          tms_api_key_enc = COALESCE(?, tms_api_key_enc),
          is_eval = ?,
          updated_at = ?
        WHERE tenant_id = ?
          AND (
            name IS NOT ?
            OR tms_api_key_hash IS NOT ?
            OR (? IS NOT NULL AND tms_api_key_enc IS NOT ?)
            OR is_eval IS NOT ?
          )`,
      )
      .bind(
        input.name,
        keyHash,
        keyEnc,
        input.isEval ? 1 : 0,
        now,
        input.tenantId,
        input.name,
        keyHash,
        keyEnc,
        keyEnc,
        input.isEval ? 1 : 0,
      )
      .run();
  }

  const row = await getTenant(db, input.tenantId);
  if (!row) {
    throw new Error(`Failed to persist tenant ${input.tenantId}`);
  }
  return row;
}

async function getTenant(db: D1Database, tenantId: string): Promise<TenantRow | null> {
  return db
    .prepare(`SELECT * FROM tenants WHERE tenant_id = ? LIMIT 1`)
    .bind(tenantId)
    .first<TenantRow>();
}

export async function listTenants(db: D1Database): Promise<TenantRow[]> {
  const res = await db.prepare(`SELECT * FROM tenants ORDER BY created_at ASC`).all<TenantRow>();
  return res.results ?? [];
}

export async function updateTenantPollCursor(
  db: D1Database,
  tenantId: string,
  lastPollPage: number,
  lastPolledAt?: string,
): Promise<boolean> {
  const safePage = Math.max(1, Math.floor(lastPollPage));
  if (lastPolledAt !== undefined) {
    const res = await db
      .prepare(
        `UPDATE tenants SET last_poll_page = ?, last_polled_at = ?, updated_at = ?
         WHERE tenant_id = ?
           AND (last_poll_page IS NOT ? OR last_polled_at IS NOT ?)`,
      )
      .bind(safePage, lastPolledAt, lastPolledAt, tenantId, safePage, lastPolledAt)
      .run();
    return (res.meta?.changes ?? 0) > 0;
  }
  const res = await db
    .prepare(
      `UPDATE tenants SET last_poll_page = ?, updated_at = ?
       WHERE tenant_id = ?
         AND last_poll_page IS NOT ?`,
    )
    .bind(safePage, nowIso(), tenantId, safePage)
    .run();
  return (res.meta?.changes ?? 0) > 0;
}

export async function claimTenantPollSlot(
  db: D1Database,
  tenantId: string,
  now: string,
  cutoffIso: string,
): Promise<boolean> {
  const res = await db
    .prepare(
      `UPDATE tenants
       SET last_polled_at = ?, updated_at = ?
       WHERE tenant_id = ?
         AND (last_polled_at IS NULL OR last_polled_at <= ?)`,
    )
    .bind(now, now, tenantId, cutoffIso)
    .run();
  return (res.meta?.changes ?? 0) > 0;
}

export async function resolveTenantApiKey(
  db: D1Database,
  env: Env,
  tenantId: string,
  prefetchedTenant?: TenantRow | null,
): Promise<string | null> {
  const tenant = prefetchedTenant !== undefined ? prefetchedTenant : await getTenant(db, tenantId);
  if (tenant?.tms_api_key_enc) {
    const secret =
      env.SESSION_SECRET ||
      (env.EVAL_ENABLED === "true" ? "dev-local-session-secret-change-in-prod" : "");
    if (secret) {
      try {
        return await decryptSecret(tenant.tms_api_key_enc, secret);
      } catch {
        // Fall through to env fallback for default tenant only.
      }
    }
  }
  const defaultKey = env.TMS_API_KEY?.trim();
  if (defaultKey) {
    const defaultHash = await sha256Hex(defaultKey);
    const defaultTenantId = env.TMS_TENANT_ID?.trim() || `tenant_${defaultHash.slice(0, 12)}`;
    if (tenantId === defaultTenantId || tenantId === "default") {
      return defaultKey;
    }
  }
  return null;
}

export async function getTenantKey(
  db: D1Database,
  env: Env,
  tenantId: string,
): Promise<{ tenantId: string; apiKey: string } | null> {
  const apiKey = await resolveTenantApiKey(db, env, tenantId);
  if (!apiKey) return null;
  return { tenantId, apiKey };
}

// --- Shipments ---

export async function upsertShipmentEvent(
  db: D1Database,
  tenantId: string,
  event: TmsNdrEvent,
  options?: { now?: string },
): Promise<{ id: string; inserted: boolean; updated: boolean }> {
  const now = options?.now ?? nowIso();
  const id = `${tenantId}:${event.ndr_id}`;

  const courierRemark = normalizeOptionalString(event.courier_remark);
  const attemptNo = event.attempt_no ?? 1;
  const incomingAttemptedAt = normalizeOptionalString(event.attempted_at) || null;
  const attemptedAtForInsert = incomingAttemptedAt ?? now;
  const paymentMode = normalizeOptionalString(event.payment_mode) || "COD";
  const codAmount = Number(event.cod_amount ?? 0);
  const customerName = normalizeOptionalString(event.customer?.name);
  const customerPhone = normalizeOptionalString(event.customer?.phone);
  const preferredLang = normalizeLanguageOrNull(event.customer?.preferred_language);
  const addressLine1 = normalizeOptionalString(event.address?.line1);
  const addressLandmark = normalizeOptionalString(event.address?.landmark);
  const addressCity = normalizeOptionalString(event.address?.city);
  const addressPincode = normalizeOptionalString(event.address?.pincode);
  const itemsJson = canonicalJson(event.items ?? []);

  // Step 1: Race-safe INSERT OR IGNORE on UNIQUE(tenant_id, ndr_id).
  const insertRes = await db
    .prepare(
      `INSERT OR IGNORE INTO shipments (
        id, tenant_id, ndr_id, awb, brand, reason_code, courier_remark,
        attempt_no, attempted_at, payment_mode, cod_amount,
        customer_name, customer_phone, preferred_language,
        address_line1, address_landmark, address_city, address_pincode,
        items_json, status, tms_status, payment_link, scheduled_date, scheduled_slot,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', 'open', NULL, NULL, NULL, ?, ?)`,
    )
    .bind(
      id,
      tenantId,
      event.ndr_id,
      event.awb,
      event.brand,
      event.reason_code,
      courierRemark,
      attemptNo,
      attemptedAtForInsert,
      paymentMode,
      codAmount,
      customerName,
      customerPhone,
      preferredLang,
      addressLine1,
      addressLandmark,
      addressCity,
      addressPincode,
      itemsJson,
      now,
      now,
    )
    .run();

  if ((insertRes.meta?.changes ?? 0) > 0) {
    return { id, inserted: true, updated: false };
  }

  // Step 2: Atomic conditional UPDATE — true no-op (0 rows written) when effective fields match.
  // Excludes updated_at, preserves missing upstream attempted_at, and preserves app-owned status/address/payment.
  const updateRes = await db
    .prepare(
      `UPDATE shipments SET
        awb = ?,
        brand = ?,
        reason_code = ?,
        courier_remark = ?,
        attempt_no = ?,
        attempted_at = COALESCE(?, attempted_at),
        payment_mode = CASE WHEN status = 'resolved_prepaid' THEN payment_mode ELSE ? END,
        cod_amount = ?,
        customer_name = CASE WHEN ? != '' THEN ? ELSE customer_name END,
        customer_phone = CASE WHEN ? != '' THEN ? ELSE customer_phone END,
        preferred_language = COALESCE(?, preferred_language),
        address_line1 = CASE WHEN status IN ('open', 'contacted', 'pending_confirmation') THEN ? ELSE address_line1 END,
        address_landmark = CASE WHEN status IN ('open', 'contacted', 'pending_confirmation') THEN ? ELSE address_landmark END,
        address_city = CASE WHEN status IN ('open', 'contacted', 'pending_confirmation') THEN ? ELSE address_city END,
        address_pincode = CASE WHEN status IN ('open', 'contacted', 'pending_confirmation') THEN ? ELSE address_pincode END,
        items_json = ?,
        updated_at = ?
      WHERE tenant_id = ?
        AND ndr_id = ?
        AND (
          awb IS NOT ?
          OR brand IS NOT ?
          OR reason_code IS NOT ?
          OR courier_remark IS NOT ?
          OR attempt_no IS NOT ?
          OR (? IS NOT NULL AND attempted_at IS NOT ?)
          OR (status != 'resolved_prepaid' AND payment_mode IS NOT ?)
          OR cod_amount IS NOT ?
          OR (? != '' AND customer_name IS NOT ?)
          OR (? != '' AND customer_phone IS NOT ?)
          OR (? IS NOT NULL AND preferred_language IS NOT ?)
          OR (status IN ('open', 'contacted', 'pending_confirmation') AND (
            address_line1 IS NOT ?
            OR address_landmark IS NOT ?
            OR address_city IS NOT ?
            OR address_pincode IS NOT ?
          ))
          OR items_json IS NOT ?
        )`,
    )
    .bind(
      // SET values
      event.awb,
      event.brand,
      event.reason_code,
      courierRemark,
      attemptNo,
      incomingAttemptedAt,
      paymentMode,
      codAmount,
      customerName,
      customerName,
      customerPhone,
      customerPhone,
      preferredLang,
      addressLine1,
      addressLandmark,
      addressCity,
      addressPincode,
      itemsJson,
      now,
      // WHERE key
      tenantId,
      event.ndr_id,
      // WHERE change detection
      event.awb,
      event.brand,
      event.reason_code,
      courierRemark,
      attemptNo,
      incomingAttemptedAt,
      incomingAttemptedAt,
      paymentMode,
      codAmount,
      customerName,
      customerName,
      customerPhone,
      customerPhone,
      preferredLang,
      preferredLang,
      addressLine1,
      addressLandmark,
      addressCity,
      addressPincode,
      itemsJson,
    )
    .run();

  return { id, inserted: false, updated: (updateRes.meta?.changes ?? 0) > 0 };
}

export async function upsertShipmentFromTms(
  db: D1Database,
  tenantId: string,
  event: TmsNdrEvent,
  options?: { now?: string },
): Promise<{ shipment: ShipmentRow; inserted: boolean; updated: boolean }> {
  const res = await upsertShipmentEvent(db, tenantId, event, options);
  const row = await getShipmentById(db, tenantId, res.id);
  if (!row) {
    throw new Error(`Failed to upsert shipment ${res.id}`);
  }
  return { shipment: row, inserted: res.inserted, updated: res.updated };
}

export async function getShipmentById(
  db: D1Database,
  tenantId: string,
  shipmentId: string,
): Promise<ShipmentRow | null> {
  return db
    .prepare(`SELECT * FROM shipments WHERE tenant_id = ? AND id = ? LIMIT 1`)
    .bind(tenantId, shipmentId)
    .first<ShipmentRow>();
}

export async function getShipmentByAwb(
  db: D1Database,
  tenantId: string,
  awb: string,
): Promise<ShipmentRow | null> {
  return db
    .prepare(
      `SELECT * FROM shipments WHERE tenant_id = ? AND awb = ? ORDER BY attempted_at DESC, updated_at DESC LIMIT 1`,
    )
    .bind(tenantId, awb)
    .first<ShipmentRow>();
}

export interface ShipmentUpdatePatch {
  status?: ShipmentStatus;
  tms_status?: string;
  payment_mode?: string;
  payment_link?: string | null;
  scheduled_date?: string | null;
  scheduled_slot?: DeliverySlot | null;
  address_line1?: string;
  address_landmark?: string;
  address_city?: string;
  address_pincode?: string;
  preferred_language?: SupportedLanguage | null;
  updated_at?: string;
}

export async function updateShipment(
  db: D1Database,
  tenantId: string,
  shipmentId: string,
  patch: ShipmentUpdatePatch,
): Promise<ShipmentRow | null> {
  const sets: string[] = [];
  const params: unknown[] = [];

  const fields: Array<[keyof ShipmentUpdatePatch, string]> = [
    ["status", "status"],
    ["tms_status", "tms_status"],
    ["payment_mode", "payment_mode"],
    ["payment_link", "payment_link"],
    ["scheduled_date", "scheduled_date"],
    ["scheduled_slot", "scheduled_slot"],
    ["address_line1", "address_line1"],
    ["address_landmark", "address_landmark"],
    ["address_city", "address_city"],
    ["address_pincode", "address_pincode"],
    ["preferred_language", "preferred_language"],
  ];

  for (const [key, col] of fields) {
    if (patch[key] !== undefined) {
      sets.push(`${col} = ?`);
      params.push(patch[key]);
    }
  }

  sets.push(`updated_at = ?`);
  params.push(patch.updated_at ?? nowIso());
  params.push(tenantId, shipmentId);

  await db
    .prepare(`UPDATE shipments SET ${sets.join(", ")} WHERE tenant_id = ? AND id = ?`)
    .bind(...params)
    .run();

  return getShipmentById(db, tenantId, shipmentId);
}

// --- Conversations ---

export async function getConversationRow(
  db: D1Database,
  conversationId: string,
  tenantId?: string,
): Promise<ConversationRow | null> {
  if (tenantId) {
    return db
      .prepare(`SELECT * FROM conversations WHERE id = ? AND tenant_id = ? LIMIT 1`)
      .bind(conversationId, tenantId)
      .first<ConversationRow>();
  }
  return db
    .prepare(`SELECT * FROM conversations WHERE id = ? LIMIT 1`)
    .bind(conversationId)
    .first<ConversationRow>();
}

export async function getConversationByShipmentId(
  db: D1Database,
  tenantId: string,
  shipmentId: string,
): Promise<ConversationRow | null> {
  return db
    .prepare(`SELECT * FROM conversations WHERE tenant_id = ? AND shipment_id = ? LIMIT 1`)
    .bind(tenantId, shipmentId)
    .first<ConversationRow>();
}

export async function getOrCreateConversation(
  db: D1Database,
  input: {
    tenantId: string;
    shipmentId: string;
    awb: string;
    channel?: "web" | "eval";
    detectedLanguage?: SupportedLanguage;
    reminderDueAt?: string | null;
    now?: string;
  },
): Promise<{ conversation: ConversationRow; created: boolean }> {
  const existing = await getConversationByShipmentId(db, input.tenantId, input.shipmentId);
  if (existing) {
    return { conversation: existing, created: false };
  }

  const now = input.now ?? nowIso();
  const id = makeId("conv");
  const lang = input.detectedLanguage ?? "en";

  await db
    .prepare(
      `INSERT OR IGNORE INTO conversations (
        id, tenant_id, shipment_id, awb, channel, detected_language, manual_language,
        state, pending_action_json, bot_paused, opted_out,
        reminder_sent_at, reminder_due_at, escalated_at, first_contacted_at, resolved_at,
        no_order_attempts, ai_cost_inr, llm_calls_count, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'auto', 'awaiting_reply', NULL, 0, 0, NULL, ?, NULL, NULL, NULL, 0, 0, 0, ?, ?)`,
    )
    .bind(
      id,
      input.tenantId,
      input.shipmentId,
      input.awb,
      input.channel ?? "web",
      lang,
      input.reminderDueAt ?? null,
      now,
      now,
    )
    .run();

  const row = await getConversationByShipmentId(db, input.tenantId, input.shipmentId);
  if (!row) {
    throw new Error(`Failed to get or create conversation for shipment ${input.shipmentId}`);
  }
  return { conversation: row, created: row.id === id };
}

export interface ConversationUpdatePatch {
  detected_language?: SupportedLanguage;
  manual_language?: LanguagePreference;
  state?: ConversationState;
  pending_action_json?: string | null;
  bot_paused?: boolean | number;
  opted_out?: boolean | number;
  reminder_sent_at?: string | null;
  reminder_due_at?: string | null;
  escalated_at?: string | null;
  first_contacted_at?: string | null;
  resolved_at?: string | null;
  no_order_attempts?: number;
  ai_cost_inr?: number;
  llm_calls_count?: number;
  add_ai_cost_inr?: number;
  add_llm_calls?: number;
  updated_at?: string;
}

export async function updateConversation(
  db: D1Database,
  conversationId: string,
  tenantId: string,
  patch: ConversationUpdatePatch,
): Promise<ConversationRow | null> {
  const sets: string[] = [];
  const params: unknown[] = [];

  const directFields: Array<[keyof ConversationUpdatePatch, string]> = [
    ["detected_language", "detected_language"],
    ["manual_language", "manual_language"],
    ["state", "state"],
    ["pending_action_json", "pending_action_json"],
    ["reminder_sent_at", "reminder_sent_at"],
    ["reminder_due_at", "reminder_due_at"],
    ["escalated_at", "escalated_at"],
    ["first_contacted_at", "first_contacted_at"],
    ["resolved_at", "resolved_at"],
    ["no_order_attempts", "no_order_attempts"],
    ["ai_cost_inr", "ai_cost_inr"],
    ["llm_calls_count", "llm_calls_count"],
  ];

  for (const [key, col] of directFields) {
    if (patch[key] !== undefined) {
      sets.push(`${col} = ?`);
      params.push(patch[key]);
    }
  }

  if (patch.bot_paused !== undefined) {
    sets.push(`bot_paused = ?`);
    params.push(patch.bot_paused ? 1 : 0);
  }
  if (patch.opted_out !== undefined) {
    sets.push(`opted_out = ?`);
    params.push(patch.opted_out ? 1 : 0);
  }
  if (patch.add_ai_cost_inr !== undefined) {
    sets.push(`ai_cost_inr = ai_cost_inr + ?`);
    params.push(patch.add_ai_cost_inr);
  }
  if (patch.add_llm_calls !== undefined) {
    sets.push(`llm_calls_count = llm_calls_count + ?`);
    params.push(patch.add_llm_calls);
  }

  sets.push(`updated_at = ?`);
  params.push(patch.updated_at ?? nowIso());
  params.push(tenantId, conversationId);

  await db
    .prepare(`UPDATE conversations SET ${sets.join(", ")} WHERE tenant_id = ? AND id = ?`)
    .bind(...params)
    .run();

  return getConversationRow(db, conversationId, tenantId);
}

// --- Messages ---

export async function appendMessage(
  db: D1Database,
  input: {
    tenantId: string;
    conversationId: string;
    sender: MessageSender;
    text: string;
    language: SupportedLanguage;
    metadata?: Record<string, unknown> | null;
    createdAt?: string;
  },
): Promise<MessageRow> {
  const id = makeId("msg");
  const createdAt = input.createdAt ?? nowIso();
  const metadataJson = input.metadata ? JSON.stringify(input.metadata) : null;

  await db
    .prepare(
      `INSERT INTO messages (
        id, tenant_id, conversation_id, sender, text, language, metadata_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      id,
      input.tenantId,
      input.conversationId,
      input.sender,
      input.text,
      input.language,
      metadataJson,
      createdAt,
    )
    .run();

  return {
    id,
    tenant_id: input.tenantId,
    conversation_id: input.conversationId,
    sender: input.sender,
    text: input.text,
    language: input.language,
    metadata_json: metadataJson,
    created_at: createdAt,
  };
}

export async function listMessages(
  db: D1Database,
  tenantId: string,
  conversationId: string,
): Promise<MessageRow[]> {
  const res = await db
    .prepare(
      `SELECT * FROM messages WHERE tenant_id = ? AND conversation_id = ? ORDER BY created_at ASC, rowid ASC`,
    )
    .bind(tenantId, conversationId)
    .all<MessageRow>();
  return res.results ?? [];
}

// --- Timeline Events ---

export async function appendTimelineEvent(
  db: D1Database,
  input: {
    tenantId: string;
    shipmentId: string;
    conversationId?: string | null;
    eventType: TimelineEventType;
    actor: "system" | "bot" | "customer" | "ops";
    summary: string;
    details?: Record<string, unknown> | null;
    createdAt?: string;
  },
): Promise<TimelineEventRow> {
  const id = makeId("evt");
  const createdAt = input.createdAt ?? nowIso();
  const safeSummary = redactPii(input.summary);
  const detailsJson = input.details ? redactPii(JSON.stringify(input.details)) : null;

  await db
    .prepare(
      `INSERT INTO timeline_events (
        id, tenant_id, shipment_id, conversation_id, event_type, actor, summary, details_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      id,
      input.tenantId,
      input.shipmentId,
      input.conversationId ?? null,
      input.eventType,
      input.actor,
      safeSummary,
      detailsJson,
      createdAt,
    )
    .run();

  return {
    id,
    tenant_id: input.tenantId,
    shipment_id: input.shipmentId,
    conversation_id: input.conversationId ?? null,
    event_type: input.eventType,
    actor: input.actor,
    summary: safeSummary,
    details_json: detailsJson,
    created_at: createdAt,
  };
}

async function listTimelineEventRows(
  db: D1Database,
  tenantId: string,
  shipmentId: string,
): Promise<TimelineEventRow[]> {
  const res = await db
    .prepare(
      `SELECT * FROM timeline_events WHERE tenant_id = ? AND shipment_id = ? ORDER BY created_at ASC, rowid ASC`,
    )
    .bind(tenantId, shipmentId)
    .all<TimelineEventRow>();
  return res.results ?? [];
}

export async function listTimelineEvents(
  db: D1Database,
  tenantId: string,
  shipmentId: string,
): Promise<TimelineEventView[]> {
  const rows = await listTimelineEventRows(db, tenantId, shipmentId);
  return rows.map(toTimelineEventView);
}

// --- TMS Writes ---

async function listTmsWriteRows(
  db: D1Database,
  tenantId: string,
  shipmentId: string,
): Promise<TmsWriteRow[]> {
  const res = await db
    .prepare(
      `SELECT * FROM tms_writes WHERE tenant_id = ? AND shipment_id = ? ORDER BY created_at DESC, rowid DESC`,
    )
    .bind(tenantId, shipmentId)
    .all<TmsWriteRow>();
  return res.results ?? [];
}

export async function listTmsWrites(
  db: D1Database,
  tenantId: string,
  shipmentId: string,
): Promise<TmsWriteView[]> {
  const rows = await listTmsWriteRows(db, tenantId, shipmentId);
  return rows.map(toTmsWriteView);
}

export async function getTmsWriteByIdempotencyKey(
  db: D1Database,
  idempotencyKey: string,
): Promise<TmsWriteRow | null> {
  return db
    .prepare(`SELECT * FROM tms_writes WHERE idempotency_key = ? LIMIT 1`)
    .bind(idempotencyKey)
    .first<TmsWriteRow>();
}

export async function getTmsWriteById(
  db: D1Database,
  tenantId: string,
  id: string,
): Promise<TmsWriteRow | null> {
  return db
    .prepare(`SELECT * FROM tms_writes WHERE tenant_id = ? AND id = ? LIMIT 1`)
    .bind(tenantId, id)
    .first<TmsWriteRow>();
}

export async function listRetryableTmsWrites(
  db: D1Database,
  tenantId: string,
  limit = 20,
): Promise<TmsWriteRow[]> {
  const res = await db
    .prepare(
      `SELECT * FROM tms_writes
       WHERE tenant_id = ? AND status IN ('pending', 'needs_retry', 'in_flight')
       ORDER BY updated_at ASC, rowid ASC
       LIMIT ?`,
    )
    .bind(tenantId, limit)
    .all<TmsWriteRow>();
  return res.results ?? [];
}

// --- Brand Settings ---

export async function getBrandSettings(db: D1Database, brand: string): Promise<BrandSettings> {
  const row = await db
    .prepare(`SELECT * FROM brand_settings WHERE brand = ? LIMIT 1`)
    .bind(brand)
    .first<BrandSettingsRow>();

  if (!row) {
    return {
      brand,
      tone: "warm",
      allowed_languages: [...DEFAULT_ALLOWED_LANGUAGES],
      allowed_actions: [...DEFAULT_ALLOWED_ACTIONS],
      max_ai_cost_inr: 10.0,
      reminder_delay_minutes: 15,
      updated_at: nowIso(),
    };
  }
  return toBrandSettings(row);
}

export async function listBrandSettings(db: D1Database): Promise<BrandSettings[]> {
  const res = await db
    .prepare(`SELECT * FROM brand_settings ORDER BY brand ASC`)
    .all<BrandSettingsRow>();
  return (res.results ?? []).map(toBrandSettings);
}

export async function upsertBrandSettings(
  db: D1Database,
  input: {
    brand: string;
    tone?: BrandSettings["tone"];
    allowed_languages?: SupportedLanguage[];
    allowed_actions?: BrandSettings["allowed_actions"];
    max_ai_cost_inr?: number;
    reminder_delay_minutes?: number;
    updated_at?: string;
  },
): Promise<BrandSettings> {
  const current = await getBrandSettings(db, input.brand);
  const updatedAt = input.updated_at ?? nowIso();
  const tone = input.tone ?? current.tone;
  const candidateLanguages = input.allowed_languages ?? current.allowed_languages;
  const allowedLanguages = candidateLanguages.filter((l) => VALID_LANGUAGES.has(l));
  const safeLanguages = allowedLanguages.length > 0 ? allowedLanguages : DEFAULT_ALLOWED_LANGUAGES;
  const safeActions = input.allowed_actions ?? current.allowed_actions;
  const maxAiCostInr = input.max_ai_cost_inr ?? current.max_ai_cost_inr;
  const reminderDelayMinutes = input.reminder_delay_minutes ?? current.reminder_delay_minutes;

  await db
    .prepare(
      `INSERT INTO brand_settings (
        brand, tone, allowed_languages_json, allowed_actions_json,
        max_ai_cost_inr, reminder_delay_minutes, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(brand) DO UPDATE SET
        tone = excluded.tone,
        allowed_languages_json = excluded.allowed_languages_json,
        allowed_actions_json = excluded.allowed_actions_json,
        max_ai_cost_inr = excluded.max_ai_cost_inr,
        reminder_delay_minutes = excluded.reminder_delay_minutes,
        updated_at = excluded.updated_at`,
    )
    .bind(
      input.brand,
      tone,
      JSON.stringify(safeLanguages),
      JSON.stringify(safeActions),
      maxAiCostInr,
      reminderDelayMinutes,
      updatedAt,
    )
    .run();

  return getBrandSettings(db, input.brand);
}

// --- Demo Cases & Ops Queue ---

export async function listDemoCases(
  db: D1Database,
  tenantId: string,
  limit = 50,
): Promise<DemoCaseSummary[]> {
  const res = await db
    .prepare(
      `SELECT
        s.awb, s.ndr_id, s.brand, s.reason_code, s.courier_remark,
        s.preferred_language, s.address_city AS city, s.cod_amount, s.status,
        c.id AS conversation_id
       FROM shipments s
       LEFT JOIN conversations c
         ON c.tenant_id = s.tenant_id AND c.shipment_id = s.id
       WHERE s.tenant_id = ?
       ORDER BY s.attempted_at DESC, s.updated_at DESC
       LIMIT ?`,
    )
    .bind(tenantId, limit)
    .all<{
      awb: string;
      ndr_id: string;
      brand: string;
      reason_code: string;
      courier_remark: string;
      preferred_language: string | null;
      city: string;
      cod_amount: number;
      status: ShipmentStatus;
      conversation_id: string | null;
    }>();

  return (res.results ?? []).map((row) => ({
    awb: row.awb,
    ndr_id: row.ndr_id,
    brand: row.brand,
    reason_code: row.reason_code,
    courier_remark: row.courier_remark,
    preferred_language: normalizeLanguageOrNull(row.preferred_language),
    city: row.city,
    cod_amount: row.cod_amount,
    status: row.status,
    conversation_id: row.conversation_id,
  }));
}

export async function listOpsQueue(
  db: D1Database,
  tenantId: string,
  filters: OpsQueueFilters = {},
): Promise<OpsQueueItem[]> {
  const conditions: string[] = ["c.tenant_id = ?"];
  const params: unknown[] = [tenantId];

  if (filters.status && filters.status !== "all") {
    conditions.push("s.status = ?");
    params.push(filters.status);
  }
  if (filters.reason_code && filters.reason_code !== "all") {
    conditions.push("s.reason_code = ?");
    params.push(filters.reason_code);
  }
  if (filters.brand && filters.brand !== "all") {
    conditions.push("s.brand = ?");
    params.push(filters.brand);
  }
  if (filters.language && filters.language !== "all") {
    conditions.push(
      "(CASE WHEN c.manual_language != 'auto' THEN c.manual_language ELSE c.detected_language END) = ?",
    );
    params.push(filters.language);
  }
  if (filters.bot_paused === true || filters.bot_paused === "true" || filters.bot_paused === "1") {
    conditions.push("c.bot_paused = 1");
  } else if (filters.bot_paused === false || filters.bot_paused === "false" || filters.bot_paused === "0") {
    conditions.push("c.bot_paused = 0");
  }
  if (filters.search && filters.search.trim().length > 0) {
    const q = `%${filters.search.trim().toLowerCase()}%`;
    conditions.push("(LOWER(s.awb) LIKE ? OR LOWER(s.brand) LIKE ? OR LOWER(s.ndr_id) LIKE ? OR LOWER(s.address_city) LIKE ?)");
    params.push(q, q, q, q);
  }

  const limit = Math.min(Math.max(filters.limit ?? 100, 1), 500);
  params.push(limit);

  const res = await db
    .prepare(
      `SELECT
        c.id AS conversation_id,
        s.id AS shipment_id,
        s.awb,
        s.brand,
        s.reason_code,
        s.courier_remark,
        s.address_city AS city,
        s.cod_amount,
        s.status,
        c.state,
        c.detected_language,
        c.manual_language,
        c.bot_paused,
        c.opted_out,
        c.reminder_sent_at,
        c.escalated_at,
        c.ai_cost_inr,
        c.updated_at AS conv_updated_at,
        (SELECT m.text FROM messages m WHERE m.tenant_id = c.tenant_id AND m.conversation_id = c.id ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1) AS last_message_text,
        (SELECT m.created_at FROM messages m WHERE m.tenant_id = c.tenant_id AND m.conversation_id = c.id ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1) AS last_message_at,
        (SELECT w.status FROM tms_writes w WHERE w.tenant_id = c.tenant_id AND w.shipment_id = s.id AND w.status IN ('pending', 'in_flight', 'needs_retry') ORDER BY w.updated_at DESC LIMIT 1) AS pending_write_status
       FROM conversations c
       INNER JOIN shipments s
         ON s.tenant_id = c.tenant_id AND s.id = c.shipment_id
       WHERE ${conditions.join(" AND ")}
       ORDER BY COALESCE(last_message_at, c.updated_at) DESC
       LIMIT ?`,
    )
    .bind(...params)
    .all<{
      conversation_id: string;
      shipment_id: string;
      awb: string;
      brand: string;
      reason_code: string;
      courier_remark: string;
      city: string;
      cod_amount: number;
      status: ShipmentStatus;
      state: ConversationState;
      detected_language: SupportedLanguage;
      manual_language: LanguagePreference;
      bot_paused: number;
      opted_out: number;
      reminder_sent_at: string | null;
      escalated_at: string | null;
      ai_cost_inr: number;
      conv_updated_at: string;
      last_message_text: string | null;
      last_message_at: string | null;
      pending_write_status: TmsWriteStatus | null;
    }>();

  return (res.results ?? []).map((row) => ({
    conversation_id: row.conversation_id,
    shipment_id: row.shipment_id,
    awb: row.awb,
    brand: row.brand,
    reason_code: row.reason_code,
    courier_remark: row.courier_remark,
    city: row.city,
    cod_amount: row.cod_amount,
    status: row.status,
    state: row.state,
    effective_language:
      row.manual_language !== "auto" ? (row.manual_language as SupportedLanguage) : row.detected_language,
    manual_language: row.manual_language,
    bot_paused: row.bot_paused === 1,
    opted_out: row.opted_out === 1,
    reminder_sent: Boolean(row.reminder_sent_at),
    escalated: Boolean(row.escalated_at) || row.status === "escalated",
    last_message_preview: row.last_message_text ? redactPii(row.last_message_text).slice(0, 120) : "",
    last_message_at: row.last_message_at ?? row.conv_updated_at,
    ai_cost_inr: round(row.ai_cost_inr ?? 0, 4),
    pending_write_status: row.pending_write_status ?? null,
  }));
}

// --- Ops KPIs ---

export async function computeOpsKpis(db: D1Database, tenantId: string): Promise<OpsKpiSummary> {
  const shipmentStats = await db
    .prepare(
      `SELECT
        COUNT(*) AS total_ndrs,
        SUM(CASE WHEN status IN ('resolved_reattempt', 'resolved_address', 'resolved_prepaid') THEN 1 ELSE 0 END) AS rescued_count,
        SUM(CASE WHEN status IN ('resolved_reattempt', 'resolved_address', 'resolved_prepaid', 'resolved_rto', 'opted_out', 'closed_polite') THEN 1 ELSE 0 END) AS resolved_count,
        SUM(CASE WHEN status = 'resolved_rto' THEN 1 ELSE 0 END) AS rto_count,
        SUM(CASE WHEN status = 'opted_out' THEN 1 ELSE 0 END) AS opted_out_count,
        SUM(CASE WHEN status = 'escalated' THEN 1 ELSE 0 END) AS escalated_count
       FROM shipments
       WHERE tenant_id = ?`,
    )
    .bind(tenantId)
    .first<{
      total_ndrs: number | null;
      rescued_count: number | null;
      resolved_count: number | null;
      rto_count: number | null;
      opted_out_count: number | null;
      escalated_count: number | null;
    }>();

  const convStats = await db
    .prepare(
      `SELECT
        SUM(CASE WHEN first_contacted_at IS NOT NULL THEN 1 ELSE 0 END) AS contacted_count,
        SUM(CASE WHEN bot_paused = 1 THEN 1 ELSE 0 END) AS bot_paused_count,
        SUM(COALESCE(ai_cost_inr, 0)) AS total_ai_cost_inr
       FROM conversations
       WHERE tenant_id = ?`,
    )
    .bind(tenantId)
    .first<{
      contacted_count: number | null;
      bot_paused_count: number | null;
      total_ai_cost_inr: number | null;
    }>();

  const pendingWriteRow = await db
    .prepare(
      `SELECT COUNT(*) AS pending_write_count
       FROM tms_writes
       WHERE tenant_id = ? AND status IN ('pending', 'in_flight', 'needs_retry')`,
    )
    .bind(tenantId)
    .first<{ pending_write_count: number | null }>();

  const resolutionRows = await db
    .prepare(
      `SELECT first_contacted_at, created_at, resolved_at
       FROM conversations
       WHERE tenant_id = ? AND resolved_at IS NOT NULL`,
    )
    .bind(tenantId)
    .all<{
      first_contacted_at: string | null;
      created_at: string;
      resolved_at: string;
    }>();

  const durationsMin: number[] = [];
  for (const row of resolutionRows.results ?? []) {
    const startMs = Date.parse(row.first_contacted_at ?? row.created_at);
    const endMs = Date.parse(row.resolved_at);
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs) {
      durationsMin.push((endMs - startMs) / 60_000);
    }
  }
  durationsMin.sort((a, b) => a - b);

  let medianResolutionMinutes: number | null = null;
  if (durationsMin.length > 0) {
    const mid = Math.floor(durationsMin.length / 2);
    const median =
      durationsMin.length % 2 === 1
        ? durationsMin[mid]
        : (durationsMin[mid - 1] + durationsMin[mid]) / 2;
    medianResolutionMinutes = round(median, 1);
  }

  const totalNdrs = shipmentStats?.total_ndrs ?? 0;
  const contactedCount = convStats?.contacted_count ?? 0;
  const rescuedCount = shipmentStats?.rescued_count ?? 0;
  const resolvedCount = shipmentStats?.resolved_count ?? 0;
  const rtoCount = shipmentStats?.rto_count ?? 0;
  const optedOutCount = shipmentStats?.opted_out_count ?? 0;
  const escalatedCount = shipmentStats?.escalated_count ?? 0;
  const botPausedCount = convStats?.bot_paused_count ?? 0;
  const pendingWriteCount = pendingWriteRow?.pending_write_count ?? 0;
  const totalAiCostInr = round(convStats?.total_ai_cost_inr ?? 0, 4);

  return {
    total_ndrs: totalNdrs,
    contacted_count: contactedCount,
    contacted_pct: totalNdrs > 0 ? round((contactedCount / totalNdrs) * 100, 1) : 0,
    resolved_count: resolvedCount,
    rescued_count: rescuedCount,
    rescued_pct: totalNdrs > 0 ? round((rescuedCount / totalNdrs) * 100, 1) : 0,
    rto_count: rtoCount,
    opted_out_count: optedOutCount,
    escalated_count: escalatedCount,
    bot_paused_count: botPausedCount,
    pending_write_count: pendingWriteCount,
    median_resolution_minutes: medianResolutionMinutes,
    total_ai_cost_inr: totalAiCostInr,
    cost_per_rescued_inr: rescuedCount > 0 ? round(totalAiCostInr / rescuedCount, 2) : null,
    definitions: {
      rescued_count:
        "Shipments with a TMS-confirmed reattempt, address update, or prepaid conversion (resolved_reattempt + resolved_address + resolved_prepaid). Scheduled/confirmed does NOT mean delivered yet.",
      rescued_pct: "rescued_count / total_ndrs * 100. Reflects confirmed TMS rescue actions, not final delivery.",
      resolved_count:
        "All terminal dispositions: rescued_count + resolved_rto + opted_out + closed_polite.",
      contacted_count: "Conversations where at least one outbound customer contact timestamp was recorded.",
      median_resolution_minutes:
        "Median minutes from first_contacted_at (or created_at) to resolved_at across resolved conversations.",
      cost_per_rescued_inr:
        "total_ai_cost_inr divided by rescued_count (null when rescued_count is 0). Target <= ₹10.",
      pending_write_count:
        "Outbox rows in pending, in_flight, or needs_retry awaiting confirmed HTTP 2xx from TMS.",
    },
  };
}

// --- Ops Sessions ---

export async function createOpsSession(
  db: D1Database,
  username: string,
  ttlHours = 24,
): Promise<string> {
  const token = randomTokenHex(32);
  const tokenHash = await sha256Hex(token);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + ttlHours * 3_600_000).toISOString();

  await db
    .prepare(
      `INSERT INTO ops_sessions (token_hash, username, expires_at, created_at) VALUES (?, ?, ?, ?)`,
    )
    .bind(tokenHash, username, expiresAt, now.toISOString())
    .run();

  return token;
}

export async function verifyOpsSession(
  db: D1Database,
  token: string,
): Promise<{ username: string; expiresAt: string } | null> {
  if (!token) return null;
  const tokenHash = await sha256Hex(token);
  const row = await db
    .prepare(`SELECT token_hash, username, expires_at FROM ops_sessions WHERE token_hash = ? LIMIT 1`)
    .bind(tokenHash)
    .first<{ token_hash: string; username: string; expires_at: string }>();

  if (!row) return null;
  if (Date.parse(row.expires_at) <= Date.now()) {
    await db.prepare(`DELETE FROM ops_sessions WHERE token_hash = ?`).bind(tokenHash).run();
    return null;
  }
  return { username: row.username, expiresAt: row.expires_at };
}

export async function deleteOpsSession(db: D1Database, token: string): Promise<void> {
  if (!token) return;
  const tokenHash = await sha256Hex(token);
  await db.prepare(`DELETE FROM ops_sessions WHERE token_hash = ?`).bind(tokenHash).run();
}

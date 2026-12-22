// Shared API, Domain, and Database Contracts — Locked before parallel Swarm work.

export type SupportedLanguage = "en" | "hinglish" | "hi" | "ta";
export type LanguagePreference = "auto" | SupportedLanguage;
export type DeliverySlot = "morning" | "afternoon" | "evening";

export type NdrReasonCode =
  | "CUSTOMER_NOT_REACHABLE"
  | "ADDRESS_ISSUE"
  | "FUTURE_DELIVERY_REQUESTED"
  | "CUSTOMER_REFUSED"
  | "COD_NOT_READY"
  | string;

export type ShipmentStatus =
  | "open"
  | "contacted"
  | "pending_confirmation"
  | "pending_write"
  | "resolved_reattempt"
  | "resolved_address"
  | "resolved_prepaid"
  | "resolved_rto"
  | "opted_out"
  | "escalated"
  | "closed_polite";

export type ConversationState =
  | "awaiting_reply"
  | "awaiting_slot"
  | "awaiting_address"
  | "awaiting_confirmation"
  | "awaiting_prepaid_confirm"
  | "awaiting_rto_confirm"
  | "awaiting_no_order_confirm"
  | "resolved"
  | "opted_out"
  | "escalated"
  | "closed_polite";

export type TmsActionType = "reattempt" | "address" | "payment_mode" | "rto" | "opt_out";

export type TmsWriteStatus =
  | "pending"
  | "in_flight"
  | "confirmed"
  | "needs_retry"
  | "failed_permanent";

export type MessageSender = "bot" | "customer" | "ops" | "system";

export type TimelineEventType =
  | "ndr_ingested"
  | "message_sent"
  | "message_received"
  | "language_changed"
  | "action_proposed"
  | "pincode_checked"
  | "write_attempted"
  | "write_confirmed"
  | "write_failed"
  | "reminder_sent"
  | "escalated"
  | "takeover_started"
  | "takeover_ended"
  | "ops_reply"
  | "opt_out"
  | "cost_recorded";

// --- TMS API Wire Shapes ---

export interface TmsNdrEvent {
  ndr_id: string;
  awb: string;
  brand: string;
  reason_code: NdrReasonCode;
  courier_remark: string;
  attempt_no: number;
  attempted_at: string;
  payment_mode: string;
  cod_amount: number;
  customer: {
    name: string;
    phone: string;
    preferred_language: string | null;
  };
  address: {
    line1: string;
    landmark?: string;
    city: string;
    pincode: string;
  };
  items: Array<{ sku: string; name: string; qty: number }>;
}

export interface TmsNdrPageResponse {
  data: TmsNdrEvent[];
  page: number;
  per_page: number;
  total: number;
  next_page: number | null;
}

export interface TmsPincodeResponse {
  pincode: string;
  valid: boolean;
  serviceable: boolean;
  city?: string;
  state?: string;
  reason?: string;
}

export interface ReattemptPayload {
  date: string; // YYYY-MM-DD in IST
  slot: DeliverySlot;
  note?: string;
}

export interface AddressPayload {
  line1: string;
  landmark: string;
  city: string;
  pincode: string;
}

export interface PaymentModePayload {
  mode: "prepaid";
}

export interface RtoPayload {
  reason: string;
}

export type TmsActionPayload =
  | ReattemptPayload
  | AddressPayload
  | PaymentModePayload
  | RtoPayload
  | Record<string, never>;

export interface PendingAction {
  action_type: TmsActionType;
  payload: TmsActionPayload;
  summary: string;
  created_at: string;
}

// --- Normalized View Models (Safe for UI — no raw phone or API keys) ---

export interface ShipmentItem {
  sku: string;
  name: string;
  qty: number;
}

export interface SafeShipmentView {
  id: string;
  ndr_id: string;
  awb: string;
  brand: string;
  reason_code: NdrReasonCode;
  courier_remark: string;
  attempt_no: number;
  attempted_at: string;
  payment_mode: string;
  cod_amount: number;
  customer_name: string;
  customer_phone_masked: string;
  preferred_language: SupportedLanguage | null;
  address_line1: string;
  address_landmark: string;
  address_city: string;
  address_pincode: string;
  items: ShipmentItem[];
  status: ShipmentStatus;
  tms_status: string;
  payment_link: string | null;
  scheduled_date: string | null;
  scheduled_slot: DeliverySlot | null;
  updated_at: string;
}

export interface ChatMessageView {
  id: string;
  sender: MessageSender;
  text: string;
  language: SupportedLanguage;
  created_at: string;
  metadata?: Record<string, unknown> | null;
}

export interface AvailableDateOption {
  date: string; // YYYY-MM-DD IST
  day_offset: number; // 0..3
  weekday: string; // e.g. Mon
  label: string; // Localized display label
  disabled?: boolean;
}

export interface QuickReplyOption {
  id: string;
  label: string;
  value: string;
}

export interface BrandSettings {
  brand: string;
  tone: "warm" | "concise" | "formal";
  allowed_languages: SupportedLanguage[];
  allowed_actions: Array<"reattempt" | "address" | "payment_mode" | "rto">;
  max_ai_cost_inr: number;
  reminder_delay_minutes: number;
  updated_at: string;
}

export interface ConversationView {
  id: string;
  awb: string;
  channel: "web" | "eval";
  detected_language: SupportedLanguage;
  manual_language: LanguagePreference;
  effective_language: SupportedLanguage;
  state: ConversationState;
  pending_action: PendingAction | null;
  bot_paused: boolean;
  opted_out: boolean;
  reminder_sent_at: string | null;
  reminder_due_at: string | null;
  escalated_at: string | null;
  first_contacted_at: string | null;
  resolved_at: string | null;
  ai_cost_inr: number;
  llm_calls_count: number;
  created_at: string;
  updated_at: string;
  shipment: SafeShipmentView;
  messages: ChatMessageView[];
  available_dates: AvailableDateOption[];
  quick_replies: QuickReplyOption[];
  brand_settings: BrandSettings;
  last_write?: TmsWriteView | null;
}

export interface TmsWriteView {
  id: string;
  action_type: TmsActionType;
  endpoint: string;
  payload: Record<string, unknown>;
  idempotency_key: string;
  status: TmsWriteStatus;
  attempts: number;
  last_http_status: number | null;
  last_error: string | null;
  response: Record<string, unknown> | null;
  created_at: string;
  updated_at: string;
}

export interface TimelineEventView {
  id: string;
  event_type: TimelineEventType;
  actor: "system" | "bot" | "customer" | "ops";
  summary: string;
  details: Record<string, unknown> | null;
  created_at: string;
}

export interface DemoCaseSummary {
  awb: string;
  ndr_id: string;
  brand: string;
  reason_code: NdrReasonCode;
  courier_remark: string;
  preferred_language: SupportedLanguage | null;
  city: string;
  cod_amount: number;
  status: ShipmentStatus;
  conversation_id: string | null;
}

// --- Exact Automated Evaluator API Contracts ---

export interface EvalCreateConversationRequest {
  awb: string;
  tms_api_key: string;
}

export interface EvalCreateConversationResponse {
  conversation_id: string;
  messages: Array<{ text: string }>;
}

export interface EvalSendMessageRequest {
  text: string;
}

export interface EvalSendMessageResponse {
  messages: Array<{ text: string }>;
}

// --- Ops Console API Contracts ---

export interface OpsKpiSummary {
  total_ndrs: number;
  contacted_count: number;
  contacted_pct: number;
  resolved_count: number;
  rescued_count: number; // reattempt + address + prepaid CONFIRMED in TMS (NOT delivered yet!)
  rescued_pct: number;
  rto_count: number;
  opted_out_count: number;
  escalated_count: number;
  bot_paused_count: number;
  pending_write_count: number;
  median_resolution_minutes: number | null;
  total_ai_cost_inr: number;
  cost_per_rescued_inr: number | null;
  definitions: Record<string, string>;
}

export interface OpsQueueItem {
  conversation_id: string;
  shipment_id: string;
  awb: string;
  brand: string;
  reason_code: NdrReasonCode;
  courier_remark: string;
  city: string;
  cod_amount: number;
  status: ShipmentStatus;
  state: ConversationState;
  effective_language: SupportedLanguage;
  manual_language: LanguagePreference;
  bot_paused: boolean;
  opted_out: boolean;
  reminder_sent: boolean;
  escalated: boolean;
  last_message_preview: string;
  last_message_at: string;
  ai_cost_inr: number;
  pending_write_status: TmsWriteStatus | null;
}

export interface OpsCaseDetailView {
  conversation: ConversationView;
  timeline: TimelineEventView[];
  writes: TmsWriteView[];
}

export interface PincodeCheckResult {
  pincode: string;
  valid_format: boolean;
  serviceable: boolean;
  city?: string;
  state?: string;
  message: string;
}

export interface HealthResponse {
  ok: boolean;
  db: boolean;
  tms_configured: boolean;
  eval_enabled: boolean;
  gemini_configured: boolean;
  time_ist: string;
}

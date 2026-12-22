-- Dellivery NDR Rescue: D1 SQLite Schema (v1)
-- Strict tenant isolation via tenant_id on every operational table.

CREATE TABLE IF NOT EXISTS tenants (
  tenant_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  tms_api_key_hash TEXT NOT NULL,
  tms_api_key_enc TEXT,
  is_eval INTEGER NOT NULL DEFAULT 0,
  last_poll_page INTEGER NOT NULL DEFAULT 1,
  last_polled_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS shipments (
  id TEXT PRIMARY KEY, -- tenant_id:ndr_id
  tenant_id TEXT NOT NULL,
  ndr_id TEXT NOT NULL,
  awb TEXT NOT NULL,
  brand TEXT NOT NULL,
  reason_code TEXT NOT NULL,
  courier_remark TEXT NOT NULL DEFAULT '',
  attempt_no INTEGER NOT NULL DEFAULT 1,
  attempted_at TEXT NOT NULL,
  payment_mode TEXT NOT NULL DEFAULT 'COD',
  cod_amount REAL NOT NULL DEFAULT 0,
  customer_name TEXT NOT NULL DEFAULT '',
  customer_phone TEXT NOT NULL DEFAULT '',
  preferred_language TEXT, -- en | hi | ta | hinglish | null
  address_line1 TEXT NOT NULL DEFAULT '',
  address_landmark TEXT NOT NULL DEFAULT '',
  address_city TEXT NOT NULL DEFAULT '',
  address_pincode TEXT NOT NULL DEFAULT '',
  items_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'open',
  -- open | contacted | pending_confirmation | pending_write | resolved_reattempt | resolved_address | resolved_prepaid | resolved_rto | opted_out | escalated | closed_polite
  tms_status TEXT NOT NULL DEFAULT 'open',
  payment_link TEXT,
  scheduled_date TEXT,
  scheduled_slot TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(tenant_id, ndr_id)
);

CREATE INDEX IF NOT EXISTS idx_shipments_tenant_awb ON shipments(tenant_id, awb);
CREATE INDEX IF NOT EXISTS idx_shipments_tenant_status ON shipments(tenant_id, status);

CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  shipment_id TEXT NOT NULL,
  awb TEXT NOT NULL,
  channel TEXT NOT NULL DEFAULT 'web', -- web | eval
  detected_language TEXT NOT NULL DEFAULT 'en', -- en | hinglish | hi | ta
  manual_language TEXT NOT NULL DEFAULT 'auto', -- auto | en | hinglish | hi | ta
  state TEXT NOT NULL DEFAULT 'awaiting_reply',
  pending_action_json TEXT,
  bot_paused INTEGER NOT NULL DEFAULT 0,
  opted_out INTEGER NOT NULL DEFAULT 0,
  reminder_sent_at TEXT,
  reminder_due_at TEXT,
  escalated_at TEXT,
  first_contacted_at TEXT,
  resolved_at TEXT,
  no_order_attempts INTEGER NOT NULL DEFAULT 0,
  ai_cost_inr REAL NOT NULL DEFAULT 0,
  llm_calls_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(tenant_id, shipment_id)
);

CREATE INDEX IF NOT EXISTS idx_conversations_tenant_awb ON conversations(tenant_id, awb);
CREATE INDEX IF NOT EXISTS idx_conversations_reminder ON conversations(reminder_due_at, reminder_sent_at, bot_paused, opted_out);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  sender TEXT NOT NULL, -- bot | customer | ops | system
  text TEXT NOT NULL,
  language TEXT NOT NULL DEFAULT 'en',
  metadata_json TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_messages_conv_time ON messages(conversation_id, created_at);

-- Outbox for idempotent TMS writes.
-- Row MUST be persisted BEFORE any outbound HTTP write attempt.
CREATE TABLE IF NOT EXISTS tms_writes (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  shipment_id TEXT NOT NULL,
  awb TEXT NOT NULL,
  action_type TEXT NOT NULL, -- reattempt | address | payment_mode | rto | opt_out
  endpoint TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending', -- pending | in_flight | confirmed | needs_retry | failed_permanent
  attempts INTEGER NOT NULL DEFAULT 0,
  last_http_status INTEGER,
  last_error TEXT,
  response_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tms_writes_shipment ON tms_writes(tenant_id, shipment_id, created_at);
CREATE INDEX IF NOT EXISTS idx_tms_writes_retry ON tms_writes(status, updated_at);

CREATE TABLE IF NOT EXISTS timeline_events (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  shipment_id TEXT NOT NULL,
  conversation_id TEXT,
  event_type TEXT NOT NULL,
  actor TEXT NOT NULL, -- system | bot | customer | ops
  summary TEXT NOT NULL,
  details_json TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_timeline_shipment ON timeline_events(tenant_id, shipment_id, created_at);

CREATE TABLE IF NOT EXISTS brand_settings (
  brand TEXT PRIMARY KEY,
  tone TEXT NOT NULL DEFAULT 'warm', -- warm | concise | formal
  allowed_languages_json TEXT NOT NULL DEFAULT '["en","hinglish","hi","ta"]',
  allowed_actions_json TEXT NOT NULL DEFAULT '["reattempt","address","payment_mode","rto"]',
  max_ai_cost_inr REAL NOT NULL DEFAULT 10.0,
  reminder_delay_minutes INTEGER NOT NULL DEFAULT 15,
  updated_at TEXT NOT NULL
);

-- Sliding-window rate limit tracker (30 req/min per TMS key)
CREATE TABLE IF NOT EXISTS rate_limits (
  key_hash TEXT PRIMARY KEY,
  window_start_ms INTEGER NOT NULL,
  request_count INTEGER NOT NULL DEFAULT 0,
  blocked_until_ms INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS ops_sessions (
  token_hash TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- Dellivery NDR Rescue: Spec Extensions Migration (v2)
-- Adds secure expiring customer action links, simulated/verified payment records, and immutable audit logs.

CREATE TABLE IF NOT EXISTS action_tokens (
  token_hash TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  shipment_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  awb TEXT NOT NULL,
  purpose TEXT NOT NULL, -- address_correction | payment
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_action_tokens_shipment ON action_tokens(tenant_id, shipment_id, purpose);

CREATE TABLE IF NOT EXISTS payment_records (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  shipment_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  awb TEXT NOT NULL,
  amount_inr REAL NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', -- pending | verified | failed | expired
  is_simulated INTEGER NOT NULL DEFAULT 1,
  provider TEXT NOT NULL DEFAULT 'sandbox_simulation',
  external_ref TEXT,
  verified_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_payment_records_shipment ON payment_records(tenant_id, shipment_id, created_at);

CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  details_json TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_tenant_time ON audit_logs(tenant_id, created_at);

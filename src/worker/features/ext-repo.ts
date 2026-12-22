// Audit log, expiring action tokens, and simulated/verified payment repository helpers.

import { randomTokenHex, sha256Hex } from "../db/crypto";

export interface ActionTokenRow {
  token_hash: string;
  tenant_id: string;
  shipment_id: string;
  conversation_id: string;
  awb: string;
  purpose: "address_correction" | "payment";
  expires_at: string;
  used_at: string | null;
  created_at: string;
}

export interface PaymentRecordRow {
  id: string;
  tenant_id: string;
  shipment_id: string;
  conversation_id: string;
  awb: string;
  amount_inr: number;
  status: "pending" | "verified" | "failed" | "expired";
  is_simulated: number;
  provider: string;
  external_ref: string | null;
  verified_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface AuditLogRow {
  id: string;
  tenant_id: string;
  actor: string;
  action: string;
  target_type: string;
  target_id: string;
  details_json: string | null;
  created_at: string;
}

export async function appendAuditLog(
  db: D1Database,
  entry: {
    tenantId: string;
    actor: string;
    action: string;
    targetType: string;
    targetId: string;
    details?: Record<string, unknown>;
  }
): Promise<void> {
  const id = `aud_${randomTokenHex(8)}`;
  const now = new Date().toISOString();
  await db
    .prepare(
      `INSERT INTO audit_logs (id, tenant_id, actor, action, target_type, target_id, details_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      id,
      entry.tenantId,
      entry.actor,
      entry.action,
      entry.targetType,
      entry.targetId,
      entry.details ? JSON.stringify(entry.details) : null,
      now
    )
    .run();
}

export async function listAuditLogs(
  db: D1Database,
  tenantId: string,
  limit = 100
): Promise<AuditLogRow[]> {
  const res = await db
    .prepare(
      `SELECT * FROM audit_logs WHERE tenant_id = ? ORDER BY created_at DESC LIMIT ?`
    )
    .bind(tenantId, Math.min(250, Math.max(1, limit)))
    .all<AuditLogRow>();
  return res.results ?? [];
}

export async function createActionToken(
  db: D1Database,
  params: {
    tenantId: string;
    shipmentId: string;
    conversationId: string;
    awb: string;
    purpose: "address_correction" | "payment";
    ttlHours?: number;
  }
): Promise<{ token: string; expiresAt: string }> {
  const token = randomTokenHex(24);
  const tokenHash = await sha256Hex(token);
  const now = Date.now();
  const expiresAt = new Date(now + (params.ttlHours ?? 24) * 3600_000).toISOString();
  const createdAt = new Date(now).toISOString();

  await db
    .prepare(
      `INSERT INTO action_tokens
       (token_hash, tenant_id, shipment_id, conversation_id, awb, purpose, expires_at, used_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)`
    )
    .bind(
      tokenHash,
      params.tenantId,
      params.shipmentId,
      params.conversationId,
      params.awb,
      params.purpose,
      expiresAt,
      createdAt
    )
    .run();

  return { token, expiresAt };
}

export async function resolveActionToken(
  db: D1Database,
  rawToken: string
): Promise<{ status: "ok"; row: ActionTokenRow } | { status: "not_found" | "expired" | "used" }> {
  const clean = (rawToken ?? "").trim();
  if (!clean || clean.length < 16) return { status: "not_found" };
  const tokenHash = await sha256Hex(clean);
  const row = await db
    .prepare(`SELECT * FROM action_tokens WHERE token_hash = ? LIMIT 1`)
    .bind(tokenHash)
    .first<ActionTokenRow>();
  if (!row) return { status: "not_found" };
  if (row.used_at) return { status: "used" };
  if (Date.parse(row.expires_at) <= Date.now()) return { status: "expired" };
  return { status: "ok", row };
}

export async function markActionTokenUsed(db: D1Database, rawToken: string): Promise<void> {
  const tokenHash = await sha256Hex(rawToken.trim());
  await db
    .prepare(`UPDATE action_tokens SET used_at = ? WHERE token_hash = ?`)
    .bind(new Date().toISOString(), tokenHash)
    .run();
}

export async function createPaymentRecord(
  db: D1Database,
  params: {
    tenantId: string;
    shipmentId: string;
    conversationId: string;
    awb: string;
    amountInr: number;
    isSimulated?: boolean;
    provider?: string;
  }
): Promise<PaymentRecordRow> {
  const id = `pay_${randomTokenHex(8)}`;
  const now = new Date().toISOString();
  const isSim = params.isSimulated === false ? 0 : 1;
  const provider = params.provider ?? "sandbox_simulation";
  await db
    .prepare(
      `INSERT INTO payment_records
       (id, tenant_id, shipment_id, conversation_id, awb, amount_inr, status, is_simulated, provider, external_ref, verified_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, NULL, NULL, ?, ?)`
    )
    .bind(
      id,
      params.tenantId,
      params.shipmentId,
      params.conversationId,
      params.awb,
      params.amountInr,
      isSim,
      provider,
      now,
      now
    )
    .run();
  return {
    id,
    tenant_id: params.tenantId,
    shipment_id: params.shipmentId,
    conversation_id: params.conversationId,
    awb: params.awb,
    amount_inr: params.amountInr,
    status: "pending",
    is_simulated: isSim,
    provider,
    external_ref: null,
    verified_at: null,
    created_at: now,
    updated_at: now,
  };
}

export async function updatePaymentRecordStatus(
  db: D1Database,
  tenantId: string,
  shipmentId: string,
  status: "pending" | "verified" | "failed" | "expired",
  externalRef?: string
): Promise<void> {
  const now = new Date().toISOString();
  const verifiedAt = status === "verified" ? now : null;
  await db
    .prepare(
      `UPDATE payment_records
       SET status = ?, external_ref = COALESCE(?, external_ref), verified_at = COALESCE(?, verified_at), updated_at = ?
       WHERE id = (
         SELECT id FROM payment_records WHERE tenant_id = ? AND shipment_id = ? ORDER BY created_at DESC LIMIT 1
       )`
    )
    .bind(status, externalRef ?? null, verifiedAt, now, tenantId, shipmentId)
    .run();
}

export async function getLatestPaymentRecord(
  db: D1Database,
  tenantId: string,
  shipmentId: string
): Promise<PaymentRecordRow | null> {
  return db
    .prepare(
      `SELECT * FROM payment_records WHERE tenant_id = ? AND shipment_id = ? ORDER BY created_at DESC LIMIT 1`
    )
    .bind(tenantId, shipmentId)
    .first<PaymentRecordRow>();
}

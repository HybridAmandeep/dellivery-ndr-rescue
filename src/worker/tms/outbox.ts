// Durable transactional outbox for idempotent TMS writes.
// Invariant: row with exact payload_json + idempotency_key is INSERTed BEFORE any outbound fetch.
// Only HTTP 2xx marks a write confirmed; timeouts/lost responses/5xx/429 mark needs_retry.

import type {
  DeliverySlot,
  TmsActionPayload,
  TmsActionType,
  TmsWriteStatus,
} from "../../../shared/contracts";
import { redactPii, sha256Hex } from "../db/crypto";
import {
  appendTimelineEvent,
  getConversationByShipmentId,
  getTmsWriteById,
  getTmsWriteByIdempotencyKey,
  listRetryableTmsWrites,
  updateConversation,
  updateShipment,
  type TmsWriteRow,
} from "../db/repo";
import { getActionEndpoint, TmsClient, TmsClientError } from "./client";

export interface OutboxWriteInput {
  db: D1Database;
  tms: TmsClient;
  tenantId: string;
  shipmentId: string;
  awb: string;
  actionType: TmsActionType;
  payload: TmsActionPayload | Record<string, unknown>;
  logicalKeySeed?: string;
}

export interface OutboxWriteResult {
  ok: boolean;
  status: TmsWriteStatus;
  write: TmsWriteRow;
  alreadyConfirmed: boolean;
  confirmed: boolean;
  permanentFailure: boolean;
  response: Record<string, unknown> | null;
  error: string | null;
}

function nowIso(): string {
  return new Date().toISOString();
}

function makeWriteId(): string {
  return `wrt_${crypto.randomUUID().replace(/-/g, "")}`;
}

function canonicalStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalStringify).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalStringify(v)}`).join(",")}}`;
}

async function deriveIdempotencyKey(
  tenantId: string,
  shipmentId: string,
  actionType: TmsActionType,
  payload: Record<string, unknown>,
  logicalKeySeed?: string,
): Promise<string> {
  const seed = logicalKeySeed ?? canonicalStringify(payload);
  const hash = await sha256Hex(`${tenantId}:${shipmentId}:${actionType}:${seed}`);
  return `ndr_${actionType}_${hash.slice(0, 32)}`;
}

function safeParseObject(raw: string | null): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return {};
  } catch {
    return {};
  }
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

async function applyConfirmedOutcomeToDb(
  db: D1Database,
  write: TmsWriteRow,
  responseBody: Record<string, unknown>,
  now: string,
): Promise<void> {
  const payload = safeParseObject(write.payload_json);
  const tmsStatusFromBody = asString(responseBody.status);
  const conv = await getConversationByShipmentId(db, write.tenant_id, write.shipment_id);

  switch (write.action_type) {
    case "reattempt": {
      const date = asString(payload.date);
      const slot = asString(payload.slot) as DeliverySlot | null;
      await updateShipment(db, write.tenant_id, write.shipment_id, {
        status: "resolved_reattempt",
        tms_status: tmsStatusFromBody ?? "reattempt_scheduled",
        scheduled_date: date,
        scheduled_slot: slot,
        updated_at: now,
      });
      if (conv) {
        await updateConversation(db, conv.id, write.tenant_id, {
          state: "resolved",
          pending_action_json: null,
          reminder_due_at: null,
          resolved_at: conv.resolved_at ?? now,
          updated_at: now,
        });
      }
      break;
    }

    case "address": {
      await updateShipment(db, write.tenant_id, write.shipment_id, {
        status: "resolved_address",
        tms_status: tmsStatusFromBody ?? "address_updated",
        address_line1: asString(payload.line1) ?? undefined,
        address_landmark: typeof payload.landmark === "string" ? payload.landmark : undefined,
        address_city: asString(payload.city) ?? undefined,
        address_pincode: asString(payload.pincode) ?? undefined,
        updated_at: now,
      });
      if (conv) {
        await updateConversation(db, conv.id, write.tenant_id, {
          state: "resolved",
          pending_action_json: null,
          reminder_due_at: null,
          resolved_at: conv.resolved_at ?? now,
          updated_at: now,
        });
      }
      break;
    }

    case "payment_mode": {
      const paymentLink =
        asString(responseBody.payment_link) ??
        asString(responseBody.payment_url) ??
        asString(responseBody.link);
      await updateShipment(db, write.tenant_id, write.shipment_id, {
        status: "resolved_prepaid",
        tms_status: tmsStatusFromBody ?? "payment_mode_updated",
        payment_mode: "PREPAID",
        payment_link: paymentLink,
        updated_at: now,
      });
      if (conv) {
        await updateConversation(db, conv.id, write.tenant_id, {
          state: "resolved",
          pending_action_json: null,
          reminder_due_at: null,
          resolved_at: conv.resolved_at ?? now,
          updated_at: now,
        });
      }
      break;
    }

    case "rto": {
      await updateShipment(db, write.tenant_id, write.shipment_id, {
        status: "resolved_rto",
        tms_status: tmsStatusFromBody ?? "rto_requested",
        updated_at: now,
      });
      if (conv) {
        await updateConversation(db, conv.id, write.tenant_id, {
          state: "resolved",
          pending_action_json: null,
          reminder_due_at: null,
          resolved_at: conv.resolved_at ?? now,
          updated_at: now,
        });
      }
      break;
    }

    case "opt_out": {
      await updateShipment(db, write.tenant_id, write.shipment_id, {
        status: "opted_out",
        tms_status: tmsStatusFromBody ?? "opted_out",
        updated_at: now,
      });
      if (conv) {
        await updateConversation(db, conv.id, write.tenant_id, {
          state: "opted_out",
          opted_out: true,
          pending_action_json: null,
          reminder_due_at: null,
          resolved_at: conv.resolved_at ?? now,
          updated_at: now,
        });
      }
      break;
    }
  }

  await appendTimelineEvent(db, {
    tenantId: write.tenant_id,
    shipmentId: write.shipment_id,
    conversationId: conv?.id ?? null,
    eventType: "write_confirmed",
    actor: "system",
    summary: `TMS confirmed ${write.action_type} for ${write.awb}`,
    details: {
      write_id: write.id,
      action_type: write.action_type,
      endpoint: write.endpoint,
      idempotency_key: write.idempotency_key,
      tms_status: tmsStatusFromBody,
    },
    createdAt: now,
  });
}

async function executeStoredWrite(
  db: D1Database,
  tms: TmsClient,
  write: TmsWriteRow,
): Promise<OutboxWriteResult> {
  if (write.status === "confirmed") {
    return {
      ok: true,
      status: write.status,
      write,
      alreadyConfirmed: true,
      confirmed: true,
      permanentFailure: false,
      response: safeParseObject(write.response_json),
      error: null,
    };
  }

  if (write.status === "failed_permanent") {
    return {
      ok: false,
      status: write.status,
      write,
      alreadyConfirmed: false,
      confirmed: false,
      permanentFailure: true,
      response: null,
      error: write.last_error,
    };
  }

  const attemptTime = nowIso();
  const nextAttempts = (write.attempts ?? 0) + 1;
  const conv = await getConversationByShipmentId(db, write.tenant_id, write.shipment_id);

  await db
    .prepare(
      `UPDATE tms_writes
       SET status = 'in_flight', attempts = ?, updated_at = ?
       WHERE tenant_id = ? AND id = ?`,
    )
    .bind(nextAttempts, attemptTime, write.tenant_id, write.id)
    .run();

  if (write.action_type !== "opt_out") {
    await updateShipment(db, write.tenant_id, write.shipment_id, {
      status: "pending_write",
      updated_at: attemptTime,
    });
  }

  await appendTimelineEvent(db, {
    tenantId: write.tenant_id,
    shipmentId: write.shipment_id,
    conversationId: conv?.id ?? null,
    eventType: "write_attempted",
    actor: "system",
    summary: `Attempting TMS ${write.action_type} write (attempt ${nextAttempts})`,
    details: {
      write_id: write.id,
      action_type: write.action_type,
      endpoint: write.endpoint,
      idempotency_key: write.idempotency_key,
      attempt: nextAttempts,
    },
    createdAt: attemptTime,
  });

  try {
    // Re-send the EXACT persisted payload_json and idempotency_key.
    const res = await tms.executeAction(
      write.awb,
      write.action_type,
      write.payload_json,
      write.idempotency_key,
    );

    const confirmTime = nowIso();
    const responseJson = JSON.stringify(res.body ?? {});

    await db
      .prepare(
        `UPDATE tms_writes
         SET status = 'confirmed', last_http_status = ?, last_error = NULL,
             response_json = ?, updated_at = ?
         WHERE tenant_id = ? AND id = ?`,
      )
      .bind(res.status, responseJson, confirmTime, write.tenant_id, write.id)
      .run();

    const updated =
      (await getTmsWriteById(db, write.tenant_id, write.id)) ?? {
        ...write,
        status: "confirmed" as const,
        attempts: nextAttempts,
        last_http_status: res.status,
        last_error: null,
        response_json: responseJson,
        updated_at: confirmTime,
      };

    await applyConfirmedOutcomeToDb(db, updated, res.body ?? {}, confirmTime);

    return {
      ok: true,
      status: updated.status,
      write: updated,
      alreadyConfirmed: false,
      confirmed: true,
      permanentFailure: false,
      response: res.body ?? {},
      error: null,
    };
  } catch (err) {
    const failTime = nowIso();
    const isClientErr =
      err instanceof TmsClientError &&
      !err.retryable &&
      err.status !== null &&
      err.status >= 400 &&
      err.status < 500 &&
      err.status !== 429;
    const httpStatus = err instanceof TmsClientError ? err.status : null;
    const redactedError = redactPii(err instanceof Error ? err.message : String(err));
    const newStatus = isClientErr ? "failed_permanent" : "needs_retry";

    await db
      .prepare(
        `UPDATE tms_writes
         SET status = ?, last_http_status = ?, last_error = ?, updated_at = ?
         WHERE tenant_id = ? AND id = ?`,
      )
      .bind(newStatus, httpStatus, redactedError, failTime, write.tenant_id, write.id)
      .run();

    await appendTimelineEvent(db, {
      tenantId: write.tenant_id,
      shipmentId: write.shipment_id,
      conversationId: conv?.id ?? null,
      eventType: "write_failed",
      actor: "system",
      summary: isClientErr
        ? `TMS ${write.action_type} rejected permanently (${httpStatus})`
        : `TMS ${write.action_type} uncertain/failed; queued for retry`,
      details: {
        write_id: write.id,
        action_type: write.action_type,
        idempotency_key: write.idempotency_key,
        http_status: httpStatus,
        permanent: isClientErr,
        status: newStatus,
        error: redactedError,
      },
      createdAt: failTime,
    });

    const updated =
      (await getTmsWriteById(db, write.tenant_id, write.id)) ?? {
        ...write,
        status: newStatus as "failed_permanent" | "needs_retry",
        attempts: nextAttempts,
        last_http_status: httpStatus,
        last_error: redactedError,
        updated_at: failTime,
      };

    return {
      ok: false,
      status: updated.status,
      write: updated,
      alreadyConfirmed: false,
      confirmed: false,
      permanentFailure: isClientErr,
      response: null,
      error: redactedError,
    };
  }
}

export async function persistAndExecuteWrite(
  input: OutboxWriteInput,
): Promise<OutboxWriteResult> {
  const payloadObj = (input.payload ?? {}) as Record<string, unknown>;
  const idempotencyKey = await deriveIdempotencyKey(
    input.tenantId,
    input.shipmentId,
    input.actionType,
    payloadObj,
    input.logicalKeySeed,
  );

  // Check for existing outbox record first.
  let row = await getTmsWriteByIdempotencyKey(input.db, idempotencyKey);
  if (row) {
    return executeStoredWrite(input.db, input.tms, row);
  }

  // Persist BEFORE outbound fetch (crash-safe outbox pattern).
  const now = nowIso();
  const id = makeWriteId();
  const endpoint = getActionEndpoint(input.awb, input.actionType);
  const payloadJson = canonicalStringify(payloadObj);

  await input.db
    .prepare(
      `INSERT OR IGNORE INTO tms_writes (
        id, tenant_id, shipment_id, awb, action_type, endpoint, payload_json,
        idempotency_key, status, attempts, last_http_status, last_error, response_json,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, NULL, NULL, NULL, ?, ?)`,
    )
    .bind(
      id,
      input.tenantId,
      input.shipmentId,
      input.awb,
      input.actionType,
      endpoint,
      payloadJson,
      idempotencyKey,
      now,
      now,
    )
    .run();

  row = await getTmsWriteByIdempotencyKey(input.db, idempotencyKey);
  if (!row) {
    throw new Error(`Failed to persist TMS outbox write for ${input.awb}`);
  }

  return executeStoredWrite(input.db, input.tms, row);
}

export interface RetryBatchResult {
  processed: number;
  confirmed: number;
  needsRetry: number;
  failedPermanent: number;
  results: OutboxWriteResult[];
}

export async function retryPendingWrites(
  db: D1Database,
  tms: TmsClient,
  tenantId: string,
  limit = 20,
): Promise<RetryBatchResult> {
  const rows = await listRetryableTmsWrites(db, tenantId, limit);
  const results: OutboxWriteResult[] = [];
  let confirmed = 0;
  let needsRetry = 0;
  let failedPermanent = 0;

  for (const row of rows) {
    const res = await executeStoredWrite(db, tms, row);
    results.push(res);
    if (res.confirmed) confirmed += 1;
    else if (res.permanentFailure) failedPermanent += 1;
    else needsRetry += 1;
  }

  return {
    processed: rows.length,
    confirmed,
    needsRetry,
    failedPermanent,
    results,
  };
}

// TMS Reconciliation helper for ambiguous / lost-response writes.
// Checks GET /v1/shipments/{awb} BEFORE blindly retrying a write operation.

import type { AddressPayload, ReattemptPayload, TmsWriteView } from "../../../shared/contracts";
import { appendTimelineEvent, listTmsWrites, updateShipment } from "../db/repo";
import type { TmsClient } from "./client";

export interface ReconcileResult {
  checked: number;
  confirmed_from_tms: number;
  still_uncertain: number;
  details: Array<{ write_id: string; action_type: string; outcome: "already_applied" | "not_applied" | "error"; note: string }>;
}

export async function reconcileShipmentWrites(params: {
  db: D1Database;
  tms: TmsClient;
  tenantId: string;
  shipmentId: string;
  conversationId?: string;
  awb: string;
}): Promise<ReconcileResult> {
  const writes = await listTmsWrites(params.db, params.tenantId, params.shipmentId);
  const candidates = writes.filter(
    (w) => w.status === "needs_retry" || w.status === "in_flight" || w.status === "pending"
  );
  if (candidates.length === 0) {
    return { checked: 0, confirmed_from_tms: 0, still_uncertain: 0, details: [] };
  }

  let remote: Record<string, unknown>;
  try {
    remote = (await params.tms.getShipment(params.awb)) as unknown as Record<string, unknown>;
  } catch (err) {
    return {
      checked: candidates.length,
      confirmed_from_tms: 0,
      still_uncertain: candidates.length,
      details: candidates.map((w) => ({
        write_id: w.id,
        action_type: w.action_type,
        outcome: "error",
        note: err instanceof Error ? err.message : "Failed to fetch shipment from TMS",
      })),
    };
  }

  const details: ReconcileResult["details"] = [];
  let confirmed = 0;
  let uncertain = 0;
  const now = new Date().toISOString();

  for (const w of candidates) {
    const applied = matchesRemoteState(w, remote);
    if (applied) {
      await params.db
        .prepare(`UPDATE tms_writes SET status = 'confirmed', last_error = NULL, updated_at = ? WHERE id = ? AND tenant_id = ?`)
        .bind(now, w.id, params.tenantId)
        .run();
      await updateShipment(params.db, params.shipmentId, params.tenantId, {
        tms_status: String(remote.status ?? "confirmed"),
        ...(w.action_type === "reattempt"
          ? {
              status: "resolved_reattempt",
              scheduled_date: String((w.payload as unknown as ReattemptPayload).date ?? ""),
              scheduled_slot: (w.payload as unknown as ReattemptPayload).slot,
            }
          : w.action_type === "address"
            ? { status: "resolved_address" }
            : w.action_type === "payment_mode"
              ? { status: "resolved_prepaid" }
              : w.action_type === "rto"
                ? { status: "resolved_rto" }
                : w.action_type === "opt_out"
                  ? { status: "opted_out" }
                  : {}),
      });
      await appendTimelineEvent(params.db, {
        tenantId: params.tenantId,
        shipmentId: params.shipmentId,
        conversationId: params.conversationId,
        eventType: "write_confirmed",
        actor: "system",
        summary: `Reconciled ${w.action_type} from live TMS state — already applied (no duplicate write sent)`,
        details: { write_id: w.id, idempotency_key: w.idempotency_key },
        createdAt: now,
      });
      confirmed += 1;
      details.push({
        write_id: w.id,
        action_type: w.action_type,
        outcome: "already_applied",
        note: "Confirmed present in GET /v1/shipments/{awb}; marked confirmed without duplicate POST.",
      });
    } else {
      uncertain += 1;
      details.push({
        write_id: w.id,
        action_type: w.action_type,
        outcome: "not_applied",
        note: "Not reflected in current TMS shipment state; safe to retry with the same Idempotency-Key.",
      });
    }
  }

  return {
    checked: candidates.length,
    confirmed_from_tms: confirmed,
    still_uncertain: uncertain,
    details,
  };
}

function matchesRemoteState(write: TmsWriteView, remote: Record<string, unknown>): boolean {
  const remoteStatus = String(remote.status ?? "").toUpperCase();
  if (write.action_type === "opt_out") {
    return remote.opted_out === true;
  }
  if (write.action_type === "rto") {
    return remoteStatus.includes("RTO");
  }
  if (write.action_type === "payment_mode") {
    return String(remote.payment_mode ?? "").toUpperCase().includes("PREPAID");
  }
  if (write.action_type === "reattempt") {
    const na = remote.next_attempt as { date?: string; slot?: string } | null | undefined;
    const p = write.payload as unknown as ReattemptPayload;
    return Boolean(na && na.date === p.date && na.slot === p.slot);
  }
  if (write.action_type === "address") {
    const addr = remote.address as { pincode?: string; line1?: string } | null | undefined;
    const p = write.payload as unknown as AddressPayload;
    return Boolean(addr && addr.pincode === p.pincode);
  }
  return false;
}

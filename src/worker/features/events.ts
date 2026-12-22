// Lightweight in-process Server-Sent Events (SSE) broadcaster for real-time Ops updates.
// Works seamlessly on Node 24 local server and within a single Worker isolate;
// clients also auto-reconnect and poll periodically across multi-isolate edge deployments.

export interface OpsStreamEvent {
  type:
    | "ndr_ingested"
    | "message"
    | "status_changed"
    | "takeover"
    | "tms_write"
    | "payment"
    | "address_updated"
    | "heartbeat";
  tenantId: string;
  conversationId?: string;
  awb?: string;
  summary?: string;
  at: string;
}

type Listener = (event: OpsStreamEvent) => void;

const listeners = new Set<Listener>();

export function subscribeOpsEvents(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function publishOpsEvent(event: Omit<OpsStreamEvent, "at">): void {
  const full: OpsStreamEvent = { ...event, at: new Date().toISOString() };
  for (const fn of listeners) {
    try {
      fn(full);
    } catch {
      // Never let a disconnected SSE client break core workflow execution
    }
  }
}

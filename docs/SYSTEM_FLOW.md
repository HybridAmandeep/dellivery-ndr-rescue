# System Flow & State Transitions

## End-to-End NDR Recovery Flow

```mermaid
sequenceDiagram
  participant TMS as Dellivery TMS Sandbox
  participant App as Hono Backend + Outbox
  participant DB as SQLite / D1
  participant Agent as Hybrid AI Agent
  participant Cust as Customer Chat / Links
  participant Ops as Ops Dashboard (SSE)

  TMS-->>App: NDR polled (GET /v1/ndr) or webhook (POST /api/webhooks/ndr)
  App->>DB: Dedupe on UNIQUE(tenant_id, ndr_id) + timeline event
  App-->>Ops: SSE event (ndr_ingested)
  Cust->>App: Open chat / send reply (EN / Hinglish / HI / TA)
  App->>Agent: Scrub PII + block injection + detect language/intent
  Agent-->>Cust: Propose action + ask explicit confirmation
  Cust->>App: Confirm (Yes / button / expiring link)
  App->>DB: INSERT tms_writes (payload_json + Idempotency-Key) BEFORE POST
  App->>TMS: POST /v1/shipments/{awb}/... (with Idempotency-Key)
  TMS-->>App: 200 OK (or reconcile GET /v1/shipments/{awb} if response lost)
  App->>DB: Mark confirmed + update shipment + timeline + audit log
  App-->>Ops: SSE update (tms_write / status_changed)
```

## Conversation State Machine

```mermaid
stateDiagram-v2
  [*] --> awaiting_reply: NDR opened
  awaiting_reply --> awaiting_slot: Customer chooses reschedule
  awaiting_reply --> awaiting_address: Address issue / edit requested
  awaiting_reply --> awaiting_prepaid_confirm: COD not ready / prepaid requested
  awaiting_reply --> awaiting_rto_confirm: Refusal requested
  awaiting_reply --> awaiting_no_order_confirm: "Did not order"
  awaiting_slot --> awaiting_confirmation: Valid IST date + slot
  awaiting_address --> awaiting_confirmation: Valid serviceable PIN + line1
  awaiting_prepaid_confirm --> resolved: Confirmed -> TMS payment-mode
  awaiting_rto_confirm --> resolved: Confirmed -> TMS rto
  awaiting_no_order_confirm --> resolved: Confirmed -> TMS rto
  awaiting_confirmation --> resolved: Confirmed -> TMS write verified
  awaiting_reply --> escalated: 1 reminder sent, still no reply / human requested
  awaiting_reply --> opted_out: STOP (TMS opt-out, zero further replies)
  awaiting_reply --> closed_polite: Abuse (no RTO assumed)
```

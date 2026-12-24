# API Documentation & n8n Workflows

## Verified Dellivery TMS Sandbox Endpoints
Base URL: `https://d2fx6o52qv8n2b.cloudfront.net` (`Authorization: Bearer <key>`, 30 req/min/key, `429 + Retry-After`, flaky `5xx`):
- `POST /v1/sandbox/tenants` `{ "name" }` → creates tenant + sandbox API key
- `GET /v1/ndr?status=open|closed&page=1&per_page=50` → `{ data, page, per_page, total, next_page }` (supports `?awb=`)
- `GET /v1/shipments/{awb}` → `{ address, awb, brand, cod_amount, next_attempt, opted_out, payment_mode, status, timeline }`
- `GET /v1/pincodes/{pincode}` → `{ pincode, valid, serviceable }`
- `POST /v1/shipments/{awb}/reattempt` `{ date, slot, note }` (`Idempotency-Key`)
- `POST /v1/shipments/{awb}/address` `{ line1, landmark, city, pincode }` (`Idempotency-Key`)
- `POST /v1/shipments/{awb}/payment-mode` `{ mode: "prepaid" }` (`Idempotency-Key`)
- `POST /v1/shipments/{awb}/rto` `{ reason }` (`Idempotency-Key`)
- `POST /v1/shipments/{awb}/opt-out` `{}` (`Idempotency-Key`)
- `POST /v1/webhooks` `{ url }` · `POST /v1/sandbox/ndr` `{ reason_code, language, customer_name }`

## Application Endpoints (`src/worker/index.ts`)

### Health & Webhook
- `GET /api/health` → DB, TMS, eval flag, Gemini, adapter status, IST timestamp
- `POST /api/webhooks/ndr` → ingests & deduplicates NDR event (requires a matching `X-Webhook-Secret`; returns `503` if `WEBHOOK_SECRET` is unset or blank, or `401` if the configured secret is missing or incorrect in the request)

### Mandatory Automated Evaluation Endpoints
Enabled only when `EVAL_ENABLED=true` **or** `ENABLE_EVAL_ENDPOINTS=true` (`404` otherwise):
- `POST /api/eval/conversations` — Request `{ "awb", "tms_api_key" }` → Response `{ "conversation_id", "messages": [{ "text" }] }`
- `POST /api/eval/conversations/{id}/messages` — Request `{ "text" }` → Response `{ "messages": [{ "text" }] }`

### Customer Chat & Expiring Action Links
- `GET /api/chat/demo-cases` → masked demo shipments
- `POST /api/chat/conversations` `{ awb }` → opens exact AWB (`404` if unknown; never falls back to another shipment)
- `GET /api/chat/conversations/{id}` · `POST /api/chat/conversations/{id}/messages` `{ text, structured? }`
- `POST /api/chat/conversations/{id}/language` `{ preference: "auto"|"en"|"hinglish"|"hi"|"ta" }`
- `POST /api/chat/conversations/{id}/confirm` `{ decision: "confirm"|"edit"|"cancel", overridePayload? }`
- `POST /api/chat/conversations/{id}/action-link` `{ purpose: "address_correction"|"payment" }` → 24h single-use link
- `GET /api/action-links/{token}` (`404` invalid, `410` expired/used)
- `POST /api/action-links/{token}/address` → full address + live PIN serviceability → TMS write
- `POST /api/action-links/{token}/pay` `{ outcome: "success"|"failed"|"pending" }` → clearly labeled **simulated** payment
- `POST /api/pincodes/{pincode}/check` → 6-digit format + live TMS serviceability

### Protected Ops Console (`/api/ops/*`)
Requires `HttpOnly` cookie from `POST /api/ops/login` or `Authorization: Bearer <OPS_PASSWORD>`:
- `POST /api/ops/login`, `POST /api/ops/logout`, `GET /api/ops/me`
- `GET /api/ops/stream` (SSE real-time stream)
- `GET /api/ops/kpis`, `GET /api/ops/analytics` (includes *estimated* ₹150–₹200 RTO savings)
- `GET /api/ops/queue` (`?search=&status=&reason_code=&language=&brand=&bot_paused=`)
- `GET /api/ops/cases/{id}` → conversation, timeline, `tms_writes`
- `POST /api/ops/cases/{id}/takeover` `{ paused, note? }` · `POST /api/ops/cases/{id}/reply` `{ text }`
- `POST /api/ops/cases/{id}/correct-action` `{ action_type, payload, note }`
- `POST /api/ops/cases/{id}/reconcile` → verifies `GET /v1/shipments/{awb}` before retrying ambiguous writes
- `POST /api/ops/poll-now` · `GET /api/ops/brands` · `PUT /api/ops/brands/{brand}` · `GET /api/ops/audit-logs` · `GET /api/ops/adapters`

## Importable n8n Workflows (`n8n/`)
n8n serves only as the trigger layer; all state and validation stay in the backend. Configure `APP_BASE_URL`, `WEBHOOK_SECRET`, and `OPS_PASSWORD` inside n8n before activating. The NDR workflow adds the app secret to forwarded requests, so restrict access to its incoming webhook to trusted publishers before activating it.

| File | Trigger | Backend Endpoint | Purpose |
| --- | --- | --- | --- |
| `01-ndr-ingestion.json` | Webhook `dellivery-ndr-created` | `POST /api/webhooks/ndr` → `POST /api/chat/conversations` | Ingest, dedupe NDR & open chat |
| `02-customer-message-handling.json` | Webhook `dellivery-customer-message` | `POST /api/chat/conversations/{id}/messages` | Route customer replies |
| `03-reminder-automation.json` | Schedule (5 min) | `POST /api/ops/poll-now` | Single-reminder sweep |
| `04-payment-handling.json` | Webhook `dellivery-payment-verified` | `POST /api/action-links/{token}/pay` | Verified simulated payment |
| `05-tms-synchronization.json` | Schedule (10 min) | `GET /api/ops/queue` → `POST /api/ops/poll-now` | Poll TMS & retry outbox |
| `06-human-escalation.json` | Webhook `dellivery-escalate` | `POST /api/ops/cases/{id}/takeover` | Pause AI & assign Ops |

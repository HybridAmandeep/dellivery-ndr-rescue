# API Documentation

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
- `POST /v1/webhooks` `{ url }`
- `POST /v1/sandbox/ndr` `{ reason_code, language, customer_name }`

## Application Endpoints (`src/worker/index.ts`)

### Health & Webhook
- `GET /api/health` → DB, TMS, eval flag, Gemini, adapter status, IST timestamp
- `POST /api/webhooks/ndr` → ingests & deduplicates NDR event (checks `X-Webhook-Secret` if `WEBHOOK_SECRET` is configured)

### Mandatory Evaluation Endpoints
Enabled only when `EVAL_ENABLED=true` **or** `ENABLE_EVAL_ENDPOINTS=true` (returns `404` otherwise):
- `POST /api/eval/conversations`
  - Request: `{ "awb": "string", "tms_api_key": "string" }`
  - Response: `{ "conversation_id": "string", "messages": [{ "text": "string" }] }`
- `POST /api/eval/conversations/{id}/messages`
  - Request: `{ "text": "string" }`
  - Response: `{ "messages": [{ "text": "string" }] }`

### Customer Chat & Expiring Action Links
- `GET /api/chat/demo-cases` → masked demo shipments
- `POST /api/chat/conversations` `{ awb }` → opens/resumes exact AWB (returns `404` if unknown; never falls back to another shipment)
- `GET /api/chat/conversations/{id}`
- `POST /api/chat/conversations/{id}/messages` `{ text, structured? }`
- `POST /api/chat/conversations/{id}/language` `{ preference: "auto"|"en"|"hinglish"|"hi"|"ta" }`
- `POST /api/chat/conversations/{id}/confirm` `{ decision: "confirm"|"edit"|"cancel", overridePayload? }`
- `POST /api/chat/conversations/{id}/action-link` `{ purpose: "address_correction"|"payment" }` → mints expiring 24h single-use link
- `GET /api/action-links/{token}` → validates token (`404` invalid, `410` expired/used)
- `POST /api/action-links/{token}/address` → validates full address + live PIN serviceability, writes to TMS
- `POST /api/action-links/{token}/pay` `{ outcome: "success"|"failed"|"pending" }` → **simulated** payment verification (opening GET never marks prepaid)
- `POST /api/pincodes/{pincode}/check` → format + live TMS serviceability

### Protected Ops Console (`/api/ops/*`)
Requires `HttpOnly` session cookie from `POST /api/ops/login` or `Authorization: Bearer <OPS_PASSWORD>`:
- `POST /api/ops/login`, `POST /api/ops/logout`, `GET /api/ops/me`
- `GET /api/ops/stream` → real-time Server-Sent Events (SSE)
- `GET /api/ops/kpis`, `GET /api/ops/analytics` (includes *estimated* ₹150–₹200 RTO savings)
- `GET /api/ops/queue` (`?search=&status=&reason_code=&language=&brand=&bot_paused=`)
- `GET /api/ops/cases/{id}` → conversation, timeline, `tms_writes`
- `POST /api/ops/cases/{id}/takeover` `{ paused, note? }`
- `POST /api/ops/cases/{id}/reply` `{ text }`
- `POST /api/ops/cases/{id}/correct-action` `{ action_type, payload, note }`
- `POST /api/ops/cases/{id}/reconcile` → checks `GET /v1/shipments/{awb}` before retrying ambiguous writes
- `POST /api/ops/poll-now` → polls TMS feed + sweeps due reminders
- `GET /api/ops/brands`, `PUT /api/ops/brands/{brand}`
- `GET /api/ops/audit-logs`, `GET /api/ops/adapters`

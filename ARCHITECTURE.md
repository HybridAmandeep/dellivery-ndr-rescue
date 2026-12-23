# Architecture

Dellivery NDR Rescue is a **modular monolith** built in TypeScript for a five-day solo pilot. The design optimizes for deterministic safety around courier writes, persistent idempotency, low-cost multilingual recovery, and zero unnecessary infrastructure.

## 1. End-to-End System Architecture

```mermaid
flowchart LR
  TMS["Dellivery TMS Sandbox\nhttps://d2fx6o52qv8n2b.cloudfront.net\n(30 req/min/key, 429, flaky 5xx)"]
  N8N["Optional n8n Workflows\nn8n/01..06-*.json"]
  Cron["Cloudflare Cron Trigger\n(*/2 * * * *)"]
  API["Hono API & Orchestrator\nsrc/worker/index.ts"]
  Agent["Hybrid Agent\nsrc/worker/agent/*\n(rules + guardrails)"]
  Gemini["Gemini 3.5 Flash-Lite\n(optional, @google/genai\nJSON schema, 12s timeout)"]
  Outbox["TMS Outbox & Reconciler\nsrc/worker/tms/*"]
  DB["SQLite / Cloudflare D1\nmigrations/0001 + 0002"]
  SSE["In-Process SSE Bus\nGET /api/ops/stream"]
  Web["React 19 + Vite + Tailwind v3\nCustomer Chat / Action Links / Ops"]
  Eval["Automated Evaluator\nPOST /api/eval/conversations..."]

  TMS <-->|"GET /v1/ndr, /shipments, /pincodes\nPOST .../reattempt|address|payment-mode|rto|opt-out"| Outbox
  N8N -.->|"Optional webhook triggers"| API
  Cron -->|"Poll + outbox retry + reminders"| API
  API <--> DB
  API <--> Agent
  Agent -.->|"Ambiguous delivery turns only\n(PII scrubbed)"| Gemini
  API <--> Outbox
  Outbox <--> DB
  API --> SSE
  SSE --> Web
  Web <-->|"REST + 2s/4s polling fallback"| API
  Eval <-->|"EVAL_ENABLED or ENABLE_EVAL_ENDPOINTS"| API
```

### Runtime Environments
- **Production / Staging:** Cloudflare Workers (`wrangler.jsonc`) serves both the `/api/*` Hono worker and the built React SPA (`dist/`) via the `ASSETS` binding, backed by Cloudflare D1 (`dellivery-ndr-rescue-db`) and a `*/2 * * * *` Cron Trigger.
- **Local Development:** `npm start` runs `vite build` + `tsx scripts/local-server.ts` using Node 24's built-in `node:sqlite` wrapped in the same D1 interface, executing the exact Hono `createApp()` worker code (workaround for Windows Application Control blocking `workerd.exe`).

## 2. NDR → Agent → Customer Chat → TMS Write-Back → Ops Console

```mermaid
sequenceDiagram
  participant TMS as Dellivery TMS Sandbox
  participant API as Hono Backend
  participant DB as SQLite / D1
  participant Agent as Hybrid Agent
  participant Cust as Customer Chat / Links
  participant Ops as Ops Console (SSE)

  TMS-->>API: NDR feed polled (GET /v1/ndr) or webhook (POST /api/webhooks/ndr)
  API->>DB: Dedupe UNIQUE(tenant_id, ndr_id) + timeline_events
  API-->>Ops: SSE ndr_ingested
  Cust->>API: Message (EN / Hinglish / HI / TA)
  API->>API: Check STOP, opt-out, bot_paused, injection guard
  alt bot_paused == 1 (Human Takeover)
    API->>DB: Persist customer message + timeline (0 bot reply, 0 TMS write)
    API-->>Ops: SSE message / takeover sync (live to Ops)
    Ops->>API: POST /api/ops/cases/{id}/reply
    API->>DB: Persist ops message + timeline
    API-->>Cust: Delivered via 2s conversation poll (no refresh)
  else Automated mode
    API->>Agent: Detect script/language, topic guardrail, deterministic extract
    Agent-->>Gemini: Only if ambiguous delivery turn (scrubbed PII, 12s timeout)
    Gemini-->>Agent: Validated JSON intent/fields (or safe deterministic fallback)
    Agent-->>Cust: Propose action + require explicit confirmation
    Cust->>API: Explicit confirm (button, text, or single-use expiring link)
    API->>DB: INSERT tms_writes (payload_json + Idempotency-Key) BEFORE POST
    API->>TMS: POST /v1/shipments/{awb}/{action} + Idempotency-Key
    alt Lost response / 5xx / timeout
      API->>TMS: Reconcile GET /v1/shipments/{awb} before retrying
      TMS-->>API: Current remote state
    else 200 OK
      TMS-->>API: Confirmed result
    end
    API->>DB: Mark tms_writes confirmed, update shipment + timeline + audit_logs
    API-->>Ops: SSE status / message / write update
  end
```

## 3. Conversation & Shipment State Machine

`conversations.state` tracks workflow progress separately from `shipments.status` and the raw courier `shipments.tms_status`. A scheduled re-attempt (`resolved_reattempt`) is never labeled as delivered.

```mermaid
stateDiagram-v2
  [*] --> awaiting_reply: NDR opened
  awaiting_reply --> awaiting_slot: Reschedule / unavailable date / unclear
  awaiting_reply --> awaiting_address: Address issue or edit
  awaiting_reply --> awaiting_prepaid_confirm: COD not ready / prepaid request
  awaiting_reply --> awaiting_rto_confirm: Refusal request
  awaiting_reply --> awaiting_no_order_confirm: "Did not order"
  awaiting_slot --> awaiting_confirmation: Valid IST date (today..+3, no Sun) + explicit slot
  awaiting_address --> awaiting_confirmation: Valid serviceable PIN + street line
  awaiting_prepaid_confirm --> resolved: Explicit confirm -> TMS payment-mode
  awaiting_rto_confirm --> resolved: Explicit confirm -> TMS rto
  awaiting_no_order_confirm --> resolved: Explicit confirm -> TMS rto
  awaiting_confirmation --> resolved: Explicit confirm -> TMS write verified
  awaiting_reply --> escalated: 1 reminder sent + no reply / human requested
  awaiting_reply --> opted_out: STOP (TMS opt-out, zero further replies/reminders)
  awaiting_reply --> closed_polite: Abuse (no RTO assumed)
```

Human takeover is an orthogonal flag (`conversations.bot_paused = 1`) rather than a destructive state transition: pausing stops automated AI replies, reminders, and autonomous TMS writes for that conversation only, keeps the Customer Chat composer enabled, and restores automated handling on `Resume Bot` with full history preserved.

## 4. Data Model (ER Diagram)

Matches [migrations/0001_init.sql](./migrations/0001_init.sql) and [migrations/0002_spec_extensions.sql](./migrations/0002_spec_extensions.sql) verbatim. Every operational table is partitioned by `tenant_id`.

```mermaid
erDiagram
  tenants ||--o{ shipments : isolates
  tenants ||--o{ audit_logs : logs
  shipments ||--o| conversations : tracks
  conversations ||--o{ messages : contains
  shipments ||--o{ tms_writes : outbox
  shipments ||--o{ timeline_events : audits
  shipments ||--o{ action_tokens : secures
  shipments ||--o{ payment_records : tracks_payments

  tenants {
    text tenant_id PK
    text name
    text tms_api_key_hash
    text tms_api_key_enc
    int is_eval
    int last_poll_page
    text last_polled_at
    text created_at
    text updated_at
  }
  shipments {
    text id PK "tenant_id:ndr_id"
    text tenant_id
    text ndr_id "UNIQUE(tenant_id, ndr_id)"
    text awb
    text brand
    text reason_code
    text courier_remark
    int attempt_no
    text attempted_at
    text payment_mode
    real cod_amount
    text customer_name
    text customer_phone
    text preferred_language
    text address_line1
    text address_landmark
    text address_city
    text address_pincode
    text items_json
    text status
    text tms_status
    text payment_link
    text scheduled_date
    text scheduled_slot
  }
  conversations {
    text id PK
    text tenant_id
    text shipment_id "UNIQUE(tenant_id, shipment_id)"
    text awb
    text channel "web | eval"
    text detected_language
    text manual_language "auto | en | hinglish | hi | ta"
    text state
    text pending_action_json
    int bot_paused
    int opted_out
    text reminder_sent_at
    text reminder_due_at
    text escalated_at
    text first_contacted_at
    text resolved_at
    int no_order_attempts
    real ai_cost_inr
    int llm_calls_count
  }
  messages {
    text id PK
    text tenant_id
    text conversation_id
    text sender "bot | customer | ops | system"
    text text
    text language
    text metadata_json
    text created_at
  }
  tms_writes {
    text id PK
    text tenant_id
    text shipment_id
    text awb
    text action_type "reattempt | address | payment_mode | rto | opt_out"
    text endpoint
    text payload_json
    text idempotency_key UK
    text status "pending | in_flight | confirmed | needs_retry | failed_permanent"
    int attempts
    int last_http_status
    text last_error
    text response_json
  }
  timeline_events {
    text id PK
    text tenant_id
    text shipment_id
    text conversation_id
    text event_type
    text actor "system | bot | customer | ops"
    text summary
    text details_json
    text created_at
  }
  action_tokens {
    text token_hash PK
    text tenant_id
    text shipment_id
    text conversation_id
    text awb
    text purpose "address_correction | payment"
    text expires_at
    text used_at
    text created_at
  }
  payment_records {
    text id PK
    text tenant_id
    text shipment_id
    text conversation_id
    text awb
    real amount_inr
    text status "pending | verified | failed | expired"
    int is_simulated
    text provider
    text external_ref
    text verified_at
  }
  audit_logs {
    text id PK
    text tenant_id
    text actor
    text action
    text target_type
    text target_id
    text details_json
    text created_at
  }
  brand_settings {
    text brand PK
    text tone
    text allowed_languages_json
    text allowed_actions_json
    real max_ai_cost_inr
    int reminder_delay_minutes
    text updated_at
  }
  rate_limits {
    text key_hash PK
    int window_start_ms
    int request_count
    int blocked_until_ms
  }
  ops_sessions {
    text token_hash PK
    text username
    text expires_at
    text created_at
  }
```

## 5. Persistent Idempotency, Outbox & Lost-Response Reconciliation

1. **Write-ahead outbox (`tms_writes`):** Before any outbound `POST` to the TMS, the worker inserts a row with the exact `endpoint`, serialized `payload_json`, and a unique `idempotency_key`.
2. **Idempotent retries:** On transient failures (`5xx`, timeout, network loss) or restarts, retries reuse the exact stored `payload_json` and `Idempotency-Key` header. Permanent `4xx` responses transition immediately to `failed_permanent` (never retried).
3. **Lost-response reconciliation (`src/worker/tms/reconcile.ts`):** When a write succeeds remotely but the HTTP response is lost, `reconcileShipmentWrites()` calls `GET /v1/shipments/{awb}` and inspects live status (`opted_out`, `RTO`, scheduled date/slot, address fields, payment mode). If already applied, the outbox row is marked `confirmed` with zero duplicate `POST`s; otherwise it remains eligible for safe retry using the same `Idempotency-Key`.
4. **Rate limiting & backoff (`src/worker/tms/client.ts`):**
   - Sliding 60-second window capped at `30` requests/minute per API key hash, backed by D1 `rate_limits` (with an in-memory fallback for isolated unit tests).
   - `429` honors `Retry-After` (seconds or HTTP-date) and persists `blocked_until_ms`.
   - `5xx` and network/timeout errors use bounded exponential backoff (`250ms` base, `4000ms` max) + up to 25% jitter, with `maxRetries = 3` and a `10s` abort timeout per request.
5. **Cron scheduling (`wrangler.jsonc`):** `*/2 * * * *` runs NDR feed polling (deduped via `UNIQUE(tenant_id, ndr_id)`), retries pending/uncertain `tms_writes`, sends at most one reminder per eligible conversation (`REMINDER_DELAY_MINUTES`, default `15`), and escalates unanswered cases after `ESCALATION_AFTER_REMINDER_MINUTES` (default `30`). Opted-out, resolved, and bot-paused conversations are strictly excluded from reminders.

## 6. Human Takeover

- Triggered via `POST /api/ops/cases/{id}/takeover` (`{ paused: true }`), protected by Ops auth.
- Sets `bot_paused = 1` on that single conversation (other shipments remain unaffected), cancels reminder eligibility, and records a timeline + audit event.
- **Customer messaging stays open:** Customer Chat composer remains enabled during takeover (disabled only for `opted_out` or `closed_polite`), persists customer messages to `messages`, suppresses bot replies and autonomous TMS writes, and publishes Ops events.
- **Bidirectional live updates:** Ops Case Detail subscribes to `GET /api/ops/stream` (SSE) with a `4s` polling fallback; Customer Chat polls `GET /api/chat/conversations/{id}` every `2s` (without `document.hidden` gating so background tabs stay synchronized).
- **Resume Bot** sets `bot_paused = 0` and restores automated handling with full history preserved.

## 7. Security, Language & LLM Guardrails

- **No direct AI writes:** Neither deterministic rules nor Gemini can call TMS endpoints. Structured outputs pass server-side validation (`validateReattemptDate`, `isPendingActionReadyToConfirm`, live `GET /v1/pincodes/{pincode}`) and explicit customer confirmation before hitting `tms_writes`.
- **Delivery-topic guardrail (`src/worker/agent/extractor.ts`):**
  1. `STOP` / opt-out, abuse, `not_ordered`, and `no_promise` run first.
  2. Bare time words (`tomorrow`, `morning`, `kal`, `நாளை`) do **not** count as delivery context.
  3. Clear off-topic queries (weather, temperature, coding, sports, entertainment in EN/Hinglish/HI/TA) return `off_topic` deterministically with **0 Gemini calls**, **0 pending-action mutations**, and **0 TMS writes**.
  4. Mixed delivery + weather questions (`"Will the rain affect my delivery tomorrow?"`) return `delivery_question` clarification without scheduling or calling Gemini.
  5. Contextual short replies (`"tomorrow"`, `"morning"`) work when `currentState === "awaiting_slot"`, and imperative verbs (`deliver`, `reschedule`, `schedule`) preserve multi-word requests even after past-tense failure excuses (`"I was travelling. Deliver tomorrow afternoon please"`).
- **Unavailability & no-fabrication safety:** Negation/travel/uncertainty/options questions (`"I might be travelling tomorrow, what are my options?"`, `"I won't be home tomorrow"`) clear pending proposals instead of selecting that day. Missing slots are never fabricated; both UI and server reject incomplete `confirm` requests.
- **Language handling:** Detects English, Hinglish (Roman), Hindi (Devanagari), and Tamil (Tamil script). Ambiguous replies (`yes`, `no`, AWBs, PINs, emojis) never flip locale. Explicit UI selector overrides auto-detect per conversation until switched back to `Auto`.
- **PII & crypto (`src/worker/db/crypto.ts`, `src/worker/agent/pii.ts`):**
  - Phones masked in Ops (`••••••1521`); `scrubForLlm()` removes phones, emails, UPI/cards, names, street lines, and keys before Gemini calls; `redactPii()` sanitizes error messages and logs.
  - `detectPromptInjection()` blocks instruction overrides and secret/data exfiltration.
  - `safeTimingEqual()` compares Ops credentials and `X-Webhook-Secret`; Ops cookies are `HttpOnly`.
  - Evaluator keys live in isolated `eval_<sha256_prefix>` tenants and are encrypted at rest with AES-GCM (`v1:` prefix) using `SESSION_SECRET`.
  - Action link tokens (`address_correction`, `payment`) store only SHA-256 hashes, expire after 24h, and return `410` on reuse/expiry. Payment links are clearly labeled **simulated** and never accept OTP/card/UPI PINs.

## 8. Design Trade-Offs

| Choice | Chosen | Alternative Considered | Rationale |
| --- | --- | --- | --- |
| Database | SQLite / Cloudflare D1 | PostgreSQL + Prisma | Zero external DB setup; runs identically on D1 and Node 24 `node:sqlite`; atomic transactions + `UNIQUE` constraints cover dedupe and outbox. Trade-off: single-region primary, weaker concurrency than Postgres at high write scale. |
| Compute & Jobs | Cloudflare Workers + Cron (`*/2 min`) | Vercel Hobby + external queue | Vercel Hobby caps scheduled triggers at coarser intervals/jitter; Workers Free gives predictable `*/2 min` cron ticks in the same deployment as the SPA and API, with `tms_writes` replacing Redis/BullMQ. Trade-off: stateless isolates require DB-backed rate limits and single-process SSE caveats (see below). |
| AI Architecture | Hybrid deterministic rules + optional Gemini 3.5 Flash-Lite | LLM-only agent | Common intents resolve in `<10ms` at `₹0` with predictable safety; Gemini runs only on genuinely ambiguous delivery turns (`scrubbed` PII, `12s` timeout, safe fallback). Trade-off: cold Gemini calls take ~`8–10s` (`~1.8s` warm), and heuristic patterns need occasional tuning for unseen phrasing. |
| Live Updates | SSE (`GET /api/ops/stream`) + short polling fallback | WebSockets / Durable Objects | Native `EventSource`, zero extra bindings or paid tiers. Trade-off: in-process SSE broadcasts stay within one isolate, so Customer Chat polls every `2s` and Ops Case Detail falls back to `4s` polling whenever SSE is disconnected. |
| Frontend | React 19 + Vite + Tailwind v3 | Next.js + shadcn/ui | Cleanly converts the 5 Stitch HTML exports, avoids SSR overhead, and builds in `~1.5s`. |
| Automation | Optional importable `n8n/01..06-*.json` | n8n as core orchestrator | Keeps state, idempotency, and safety validation inside one testable TypeScript backend rather than scattered across GUI workflow nodes. |

# Architecture, Flows, Schema, AI & Security

Dellivery NDR Rescue is a **modular monolith** built in TypeScript for a five-day solo pilot, prioritizing deterministic safety, idempotent TMS integration, and easy explainability.

## 1. System Architecture

```mermaid
flowchart LR
  TMS["Dellivery TMS Sandbox\n(30 req/min, flaky 5xx/429)"]
  N8N["n8n Workflows (optional)\nn8n/01..06-*.json"]
  Cron["Cron Trigger (*/2 min)\nPoll + Outbox Retry + Reminders"]
  API["Hono API Orchestrator\nsrc/worker/index.ts"]
  Agent["Hybrid AI Agent\nsrc/worker/agent/*"]
  Gemini["Gemini 2.5 Flash (optional)\n@google/genai JSON Schema"]
  DB["SQLite / Cloudflare D1\n(migrations 0001 + 0002)"]
  SSE["In-Process SSE Bus\nGET /api/ops/stream"]
  Web["React 19 + Vite + Tailwind v3\nCustomer Chat / Links / Ops"]
  Eval["Evaluator Harness\n/api/eval/conversations..."]

  TMS <-->|Rate-limited + Idempotency-Key| API
  N8N -->|Webhooks / Scheduled HTTP| API
  Cron --> API
  API <--> DB
  API <--> Agent
  Agent -.->|PII-scrubbed, ambiguous turns| Gemini
  API --> SSE
  SSE --> Web
  Web <--> API
  Eval <-->|ENABLE_EVAL_ENDPOINTS / EVAL_ENABLED| API
```

### Why This Stack (vs. Reference Stack)
| Layer | Reference | Implemented | Reason |
| --- | --- | --- | --- |
| Frontend | Next.js + shadcn/ui | React 19 + Vite + Tailwind v3 | Preserves the 5 Stitch HTML references; zero SSR complexity; ~2s builds. |
| Backend | Node.js + TS | Hono + TS (`src/worker/index.ts`) | Same app runs on Cloudflare Workers and Node 24 (`scripts/local-server.ts`). |
| Database | PostgreSQL + Prisma | SQLite / Cloudflare D1 | Docker/Postgres not installed locally; zero external DB setup. |
| Jobs | Redis + BullMQ | Cron Triggers (`*/2 min`) + `tms_writes` outbox | Durable outbox replaces transient queues; zero Redis dependency. |
| Automation | n8n | 6 importable JSONs in `n8n/` | Ready for optional `docker compose up n8n`; backend owns state & validation. |
| Real-time | WebSocket / SSE | SSE (`GET /api/ops/stream`) | Native `EventSource`, auto-reconnect, zero extra infra. |
| AI | Gemini / OpenAI | `@google/genai` (`gemini-3.5-flash-lite`) + deterministic rules | Works offline at ₹0; optional structured Gemini fallback for ambiguous turns. |

## 2. End-to-End Flow & State Machine

```mermaid
sequenceDiagram
  participant TMS as Dellivery TMS Sandbox
  participant App as Hono Backend + Outbox
  participant DB as SQLite / D1
  participant Agent as Hybrid AI Agent
  participant Cust as Customer Chat / Links
  participant Ops as Ops Dashboard (SSE)

  TMS-->>App: NDR polled (GET /v1/ndr) or webhook (POST /api/webhooks/ndr)
  App->>DB: Dedupe UNIQUE(tenant_id, ndr_id) + timeline event
  App-->>Ops: SSE ndr_ingested
  Cust->>App: Reply (EN / Hinglish / HI / TA)
  App->>Agent: Scrub PII + injection guard + detect language/intent
  Agent-->>Cust: Propose action + ask explicit confirmation
  Cust->>App: Explicit Confirm (button / text / expiring link)
  App->>DB: INSERT tms_writes (payload_json + Idempotency-Key) BEFORE POST
  App->>TMS: POST /v1/shipments/{awb}/... (Idempotency-Key)
  TMS-->>App: 200 OK (or reconcile GET /v1/shipments/{awb} if response lost)
  App->>DB: Mark confirmed + update shipment + timeline + audit log
  App-->>Ops: SSE tms_write / status_changed
```

```mermaid
stateDiagram-v2
  [*] --> awaiting_reply: NDR opened
  awaiting_reply --> awaiting_slot: Reschedule / unavailable date
  awaiting_reply --> awaiting_address: Address issue / edit
  awaiting_reply --> awaiting_prepaid_confirm: COD not ready / prepaid
  awaiting_reply --> awaiting_rto_confirm: Refusal
  awaiting_reply --> awaiting_no_order_confirm: "Did not order"
  awaiting_slot --> awaiting_confirmation: Valid IST date + explicit slot
  awaiting_address --> awaiting_confirmation: Valid serviceable PIN + line1
  awaiting_prepaid_confirm --> resolved: Confirmed -> TMS payment-mode
  awaiting_rto_confirm --> resolved: Confirmed -> TMS rto
  awaiting_no_order_confirm --> resolved: Confirmed -> TMS rto
  awaiting_confirmation --> resolved: Confirmed -> TMS write verified
  awaiting_reply --> escalated: 1 reminder sent, no reply / human requested
  awaiting_reply --> opted_out: STOP (TMS opt-out, zero further replies)
  awaiting_reply --> closed_polite: Abuse (no RTO assumed)
```

## 3. Database Schema

Migrations: [0001_init.sql](../migrations/0001_init.sql) and [0002_spec_extensions.sql](../migrations/0002_spec_extensions.sql).

```mermaid
erDiagram
  tenants ||--o{ shipments : isolates
  shipments ||--o| conversations : tracks
  conversations ||--o{ messages : contains
  shipments ||--o{ tms_writes : outbox
  shipments ||--o{ timeline_events : audits
  shipments ||--o{ action_tokens : secures
  shipments ||--o{ payment_records : records
  tenants ||--o{ audit_logs : logs

  tenants { text tenant_id PK text name text tms_api_key_hash text tms_api_key_enc int is_eval }
  shipments { text id PK text tenant_id text ndr_id text awb text brand text reason_code text status text tms_status text scheduled_date text scheduled_slot }
  conversations { text id PK text tenant_id text shipment_id text awb text detected_language text manual_language text state int bot_paused int opted_out real ai_cost_inr }
  messages { text id PK text conversation_id text sender text text text language }
  tms_writes { text id PK text shipment_id text action_type text payload_json text idempotency_key UK text status int attempts }
  timeline_events { text id PK text shipment_id text event_type text actor text summary }
  action_tokens { text token_hash PK text shipment_id text purpose text expires_at text used_at }
  payment_records { text id PK text shipment_id real amount_inr text status int is_simulated }
  audit_logs { text id PK text tenant_id text actor text action text target_id }
  brand_settings { text brand PK text tone text allowed_languages_json text allowed_actions_json real max_ai_cost_inr int reminder_delay_minutes }
  rate_limits { text key_hash PK int window_start_ms int request_count int blocked_until_ms }
  ops_sessions { text token_hash PK text username text expires_at }
```

## 4. Hybrid AI Agent & Security

- **No direct AI writes:** LLM/extractor returns structured JSON only; every write passes deterministic validation + explicit confirmation + `tms_writes` outbox.
- **Unavailability safety:** Negation/travel/uncertainty/options questions (`"I might be travelling tomorrow, what are my options?"`, `"I won't be home tomorrow"`, plus Hinglish/HI/TA equivalents) never auto-select that date, while past-tense failure excuses (`"I was travelling. Deliver tomorrow morning"`) still parse the requested future date.
- **No fabricated slots:** Missing slots stay empty (`awaiting_slot`), blocking `confirm` both in UI and server-side until both a valid IST date (today..+3, no Sundays) and explicit slot (`morning|afternoon|evening`) are selected.
- **Language detection:** EN / Hinglish (Roman) / Hindi (Devanagari) / Tamil script; never flips on ambiguous replies (`yes`, `no`, AWB, PIN, emoji); manual selector overrides auto-detect per conversation.
- **PII & security:** Phones masked (`******1521`); `scrubForLlm()` removes phones/emails/UPI/cards/addresses/names/keys before LLM calls; `redactPii()` sanitizes error logs; `detectPromptInjection()` blocks instruction overrides and secret/data exfiltration; `safeTimingEqual()` compares Ops password and `X-Webhook-Secret`; eval keys live in isolated `eval_<hash>` tenants and are AES-GCM encrypted (`v1:`) at rest; expiring action tokens store SHA-256 hashes only and return `410` on replay; simulated payment links never collect OTP/card/UPI PIN and never mark prepaid on open.

## 5. Known Limitations

1. Docker, PostgreSQL, Redis, and n8n are not installed on the build machine (`Dockerfile`, `docker-compose.yml`, and `n8n/*.json` are ready-to-use configs, not executed locally).
2. Local `workerd.exe` is blocked by Windows Application Control; use `npm start` (`scripts/local-server.ts` on Node 24) locally.
3. Payment links (`/pay/:token`) are clearly labeled sandbox simulations; TMS sandbox does not expose courier slot capacity.
4. `GEMINI_API_KEY` returned `usedLlm: false` in the local diagnostic (fell back silently to deterministic mode); live Gemini calls and optional Telegram/Twilio tokens are unverified.
5. Outbound voice bonus is **incomplete** (no sandbox telephony channel).
6. Static HTML files in `screens/` are Stitch design references (mock AWBs `DLV-7310-IN`/`DLV-8492-IN`) — never served as the real app.
7. Remote Cloudflare deploy and public GitHub push are pending user approval.

# Dellivery NDR Rescue

A multilingual Non-Delivery Report (NDR) rescue platform that contacts customers after failed delivery attempts, collects explicitly confirmed recovery preferences, updates the Transport Management System (TMS) idempotently, and gives operations teams real-time visibility and human takeover.

- **Live Demo:** https://dellivery-ndr-rescue.dellivery-ndr-rescue.workers.dev
- **Ops Console:** https://dellivery-ndr-rescue.dellivery-ndr-rescue.workers.dev/ops
- **Health Check:** https://dellivery-ndr-rescue.dellivery-ndr-rescue.workers.dev/api/health
- **Repository:** https://github.com/HybridAmandeep/dellivery-ndr-rescue

> [!IMPORTANT]
> **Reviewer Access — Isolated Sandbox Demo**
>
> | Setting | Value |
> | --- | --- |
> | Ops Console URL | `/ops` |
> | Username | `ops` |
> | Password | `dellivery-ops-dev-change-me` |
>
> These public demo credentials are **only for the isolated evaluation sandbox**. Private API keys (`TMS_API_KEY`, `GEMINI_API_KEY`, `SESSION_SECRET`, `WEBHOOK_SECRET`, optional Telegram/Twilio tokens) are never committed to Git; store them in gitignored `.dev.vars` locally or Cloudflare Workers secrets in production.

## Overview

Failed first-attempt deliveries drive repeat delivery attempts and costly Return-to-Origin (RTO) shipments. Dellivery NDR Rescue pairs a deterministic recovery state machine with optional Gemini fallback (`gemini-3.5-flash-lite`) for genuinely ambiguous delivery messages. Every TMS write requires explicit customer confirmation, passes server-side validation, and is persisted to an idempotent outbox before any outbound HTTP request.

**Stack:** React 19, Vite 6, Tailwind CSS v3, TypeScript, Hono, SQLite / Cloudflare D1, Cloudflare Workers (`*/2 * * * *` cron), SSE. Optional: Gemini 3.5 Flash-Lite, n8n (`n8n/01..06-*.json`), Telegram/Twilio adapters.

See [ARCHITECTURE.md](./ARCHITECTURE.md) for system diagrams, ER schema, state machine, outbox/reconciliation design, security guardrails, and trade-offs.

## Feature Status

| Feature | Status | Notes |
| --- | --- | --- |
| TMS polling, pagination, dedupe, `30/min` rate limit, `429 Retry-After`, backoff | Implemented & Tested | Verified with unit tests and live TMS sandbox |
| Persistent `tms_writes` outbox, `Idempotency-Key`, lost-response reconciliation | Implemented & Tested | Reconciles `GET /v1/shipments/{awb}` before retrying |
| Multilingual chat (EN, Hinglish, Hindi, Tamil) + manual override | Implemented & Tested | Native Devanagari/Tamil scripts; no flip on bare yes/no/AWB/PIN/emoji |
| Rescheduling (IST today..+3, no Sundays, morning/afternoon/evening) | Implemented & Tested | Blocks confirm without valid date + explicit slot; handles unavailability/uncertainty |
| Delivery-topic guardrail (weather/coding/off-topic) | Implemented & Tested | `0` Gemini calls & `0` TMS writes for off-topic or mixed weather/delivery questions |
| Address correction + live PIN serviceability + expiring single-use links | Implemented & Tested | Both in-chat and `/address/:token`; replay returns `410` |
| Prepaid switch + payment link flow | Partial (Simulated) | TMS `payment-mode` write works live; `/pay/:token` is a labeled sandbox simulation |
| Refusal / RTO, "did not order", abuse close without RTO, `STOP` opt-out | Implemented & Tested | `STOP` calls TMS opt-out and cancels future replies/reminders |
| Single reminder + escalation without reply | Implemented & Tested | Cron runs every `2 min`; suppresses reminders for paused/opted-out/resolved cases |
| Ops Console (queue, filters, timeline, KPIs, brand config, audit logs) | Implemented & Tested | Protected by `HttpOnly` session cookie or Bearer token; phones masked |
| Human takeover (`Take Over` / `Resume Bot`) | Implemented & Tested | Pauses bot/reminders only; customer composer stays enabled; dual-session Chrome E2E passed |
| Exact evaluator endpoints (`/api/eval/conversations...`) | Implemented & Tested | Gated by `EVAL_ENABLED=true` or `ENABLE_EVAL_ENDPOINTS=true` |
| Gemini fallback (`gemini-3.5-flash-lite`) | Implemented & Tested (Local) | Verified live (`usedLlm: true`, PII scrubbed, `12s` timeout); cold latency ~`8–10s` |
| n8n workflows & Docker Compose | Partial (Config Only) | 6 JSON workflows + `Dockerfile`/`docker-compose.yml` provided; not executed locally (no Docker/n8n installed) |
| Telegram / Twilio adapters | Partial (Not Live-Verified) | Adapter interfaces implemented; no external tokens configured |
| Outbound voice call bonus | Not Implemented | No sandbox telephony channel available |

## Fresh-Machine Setup

Prerequisites: **Node.js 24+** and **npm**. Full step-by-step instructions (including Cloudflare deployment, D1 migrations, and troubleshooting) live in [SETUP.md](./SETUP.md).

```powershell
git clone https://github.com/HybridAmandeep/dellivery-ndr-rescue.git
cd dellivery-ndr-rescue
npm install
Copy-Item .env.example .dev.vars
```

Edit `.dev.vars` (gitignored) with your own values — `.env.example` contains **placeholders only**:
- `TMS_BASE_URL=https://d2fx6o52qv8n2b.cloudfront.net`
- `TMS_API_KEY=<create via POST /v1/sandbox/tenants>`
- `OPS_USERNAME=ops` and `OPS_PASSWORD=<strong-password>`
- `SESSION_SECRET=<random-32+-byte-hex>`
- `EVAL_ENABLED=true` (or `ENABLE_EVAL_ENDPOINTS=true`) only when running automated evaluations
- `GEMINI_API_KEY=` (optional; leave blank for `₹0` deterministic mode)

Start the app (builds React SPA + runs Node 24 server with `node:sqlite`):

```powershell
npm start
```

- Customer chat: http://127.0.0.1:8787/
- Operations console: http://127.0.0.1:8787/ops
- Health check: http://127.0.0.1:8787/api/health

> The `screens/` directory preserves the 5 Stitch HTML exports as design references only; the running app serves the React frontend from `dist/`.

## Exact Evaluation API

Enabled only when `EVAL_ENABLED=true` or `ENABLE_EVAL_ENDPOINTS=true` (`404` otherwise):

- `POST /api/eval/conversations` — `{ "awb", "tms_api_key" }` → `{ "conversation_id", "messages": [{ "text" }] }`
- `POST /api/eval/conversations/{id}/messages` — `{ "text" }` → `{ "messages": [{ "text" }] }`

Both endpoints use the same production orchestrator (`openConversation` / `handleCustomerTurn`), store each caller key in an isolated encrypted tenant, finish any confirmed TMS write-back before returning, and never log or return the API key. See [docs/API_AND_N8N.md](./docs/API_AND_N8N.md).

## Verification & Test Results

```powershell
npm run typecheck
npm run build
npm test
npm run eval:harness
npm run deploy:dry-run
```

| Check | Result | Notes |
| --- | --- | --- |
| `npm run typecheck` | Passed | Client + Worker TypeScript checks |
| `npm run build` | Passed | Vite production bundle (`dist/`) |
| `npm test` | **45 / 45 passed** | 7 Vitest files (`tms-and-outbox`, `agent-and-safety`, `shipment-selection`, `spec-extensions`, `reschedule-intent`, `human-takeover`, `topic-guardrail`) |
| `npm run eval:harness` | **100% (300 / 300)** | `deterministic_only` mode on 300-sample pilot dataset (`en` 94/94, `hi` 69/69, `hinglish` 88/88, `ta` 49/49; `183` rescued in fake TMS; `0` LLM calls / `₹0`) |
| `npm run deploy:dry-run` | Passed | Cloudflare Workers bundle dry-run |
| Dual-session Chrome E2E | **5 / 5 passed** | Takeover → customer send (0 bot replies/TMS writes) → Ops live reply → isolation → Resume Bot |
| Live Gemini fallback check | Passed (`usedLlm: true`) | `gemini-3.5-flash-lite` on ambiguous synthetic turn (`scrubbedContainsPhone: false`, `tmsWrites: 0`); `0` LLM calls for off-topic and deterministic turns |
| Live Cloudflare `/api/health` | Passed (`ok: true`) | `db`, `tms_configured`, `eval_enabled`, `gemini_configured` all `true` |

> **Honest caveat:** The `300/300` eval score reflects the structured 300-conversation pilot sample in `deterministic_only` mode (no auto-confirm crutches, no hard-coded answers). Sandbox outcomes are not live courier deliveries; estimated RTO savings (`₹150–₹200`/shipment) are estimates only.

## Known Limitations

1. **Docker / Postgres / Redis / n8n** are not installed on the build machine; `Dockerfile`, `docker-compose.yml`, and `n8n/*.json` are ready-to-import configs, not executed locally.
2. **Windows Application Control** blocks local `workerd.exe`; local runs use `scripts/local-server.ts` (Node 24 `node:sqlite`) executing the same Hono app.
3. **Payment links** (`/pay/:token`) are clearly labeled sandbox simulations; the TMS sandbox does not expose real courier slot capacity.
4. **Gemini cold latency:** Live `gemini-3.5-flash-lite` calls measured ~`8.3–9.6s` cold (`~1.8s` warm); requests exceeding the `12s` timeout fall back safely to deterministic handling. Cost-per-call INR constants in `extractor.ts` are conservative estimates.
5. **In-process SSE:** Live push works within a single Worker isolate; Customer Chat polls every `2s` and Ops Case Detail falls back to `4s` polling when SSE is disconnected.
6. **Outbound voice** and live **Telegram/Twilio** integrations are not verified (no sandbox telephony/messaging credentials).

## AI Usage Log

| Tool | Role in Build | Human Decisions & Verification |
| --- | --- | --- |
| **Antigravity / Gemini** | Assisted planning, Swarm-style parallel implementation (`src/worker/`, `src/web/`, `tests/`, `migrations/`, `docs/`), debugging (eval schema mismatch, Hindi regex false positive, duplicate edit cleanup, `zod` v4 migration, `gemini-2.5-flash` 404 → `gemini-3.5-flash-lite`), automated tests, and documentation drafting. | Human directed scope, prioritized bug fixes (shipment selection, reschedule unavailability, human takeover composer, delivery-topic guardrail, live Gemini verification), reviewed diffs, configured local `.dev.vars` and Cloudflare secrets, and owns the final push/deployment approval. All claims checked against actual tool output. |
| **Google Stitch** | Generated the 5 initial UI screen references exported into `screens/` (`CustomerChat`, `RescheduleConfirmation`, `OpsCaseDetail`, `AddressCorrection`, `OpsQueue`). | Converted into data-driven React components under `src/web/`; static Stitch HTML files kept strictly as design references and never served as the live app. |
| **Ponytail** | Guided simplification and cleanup (dead-code removal, consolidating `docs/` from 13 files to 5, keeping minimal diffs, ending reviews with explicit skipped/risk notes). | Kept a pre-cleanup Git checkpoint (`9060cf0`), rejected removing required tests/safety checks, and re-verified typecheck, build, tests, evals, and deployment dry-run after every cleanup batch. |

No AI output was accepted without verification; failed assumptions (e.g., `gemini-2.5-flash` deprecation, `workerd.exe` block, past-tense excuse regression) were diagnosed from real command outputs and fixed directly.

## Documentation

- [ARCHITECTURE.md](./ARCHITECTURE.md) — Diagrams, ER schema, state machine, outbox, guardrails & trade-offs
- [SETUP.md](./SETUP.md) — Fresh-machine runbook & Cloudflare deployment guide
- [docs/discovery.md](./docs/discovery.md) — Discovery brief, users, scope & pilot metrics (max 2 pages)
- [docs/API_AND_N8N.md](./docs/API_AND_N8N.md) — Verified TMS/App/Eval endpoints & n8n workflows
- [docs/TESTING_AND_EVALS.md](./docs/TESTING_AND_EVALS.md) — Test matrix & anonymized 300-chat eval report
- [docs/walkthrough.md](./docs/walkthrough.md) — 20-minute FDE walkthrough notes

## Author

Amandeep Kumar · [GitHub](https://github.com/HybridAmandeep)

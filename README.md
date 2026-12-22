# Dellivery NDR Rescue

Multilingual AI-powered Non-Delivery Report (NDR) rescue platform with idempotent TMS integration, expiring customer action links, simulated payment verification, real-time SSE Ops Console, n8n workflows, and Docker/Cloudflare deployment configs.

## Documentation Index
- **[SETUP.md](./SETUP.md)** — Beginner-friendly setup & deployment runbook (Sections A–N)
- [docs/discovery.md](./docs/discovery.md) — Discovery brief (≤ 2 pages)
- [docs/walkthrough.md](./docs/walkthrough.md) — 20-minute FDE walkthrough script
- [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) — Architecture, sequence & state diagrams, DB ER schema, hybrid AI, security & known limitations
- [docs/API_AND_N8N.md](./docs/API_AND_N8N.md) — Verified TMS API, app endpoints, exact eval contracts & 6 n8n workflows
- [docs/TESTING_AND_EVALS.md](./docs/TESTING_AND_EVALS.md) — Test suites & measured 300-conversation eval results

> **Important:** The static HTML files under [screens/](./screens) are exported Stitch design references (containing hardcoded mock AWBs `DLV-7310-IN` / `DLV-8492-IN`). **Always run the real React app** via `npm start` (`http://127.0.0.1:8787/` and `/ops`).

## Quick Start
```powershell
npm install
Copy-Item .env.example .dev.vars   # fill in TMS_API_KEY, OPS_PASSWORD, SESSION_SECRET
npm start                          # builds dist/ and serves http://127.0.0.1:8787
```
See [SETUP.md](./SETUP.md) for the full fresh-machine guide.

## What Is Implemented
- **Idempotent TMS client & outbox** (`30 req/min`, `Retry-After` on 429, bounded `5xx` backoff + jitter, `tms_writes` persisted **before** send, lost-response reconciliation via `GET /v1/shipments/{awb}`).
- **Multilingual customer web chat** (English, Hinglish Roman, Hindi Devanagari, Tamil script; auto-detect without flipping on ambiguous tokens; persistent manual override; IST today..+3 excluding Sundays; morning/afternoon/evening slots; explicit confirmation before every write).
- **Secure expiring action links:** `/address/:token` (full address form + live PIN check + 24h single-use) and `/pay/:token` (clearly labeled **sandbox simulation** — opening never marks prepaid).
- **Safety & compliance:** PII scrubbing before LLM & logs, prompt-injection guard, `STOP` opt-out (1 confirmation, cancels reminders, calls TMS opt-out), polite abuse close without RTO, no-order non-argumentative flow, never promises refunds/discounts/free delivery.
- **Protected Ops Console:** login cookie, real-time SSE (`● Live SSE`), KPIs (`scheduled != delivered`), estimated ₹150–₹200 RTO savings (explicitly labeled estimated), filterable queue, exact shipment selection (`activeReqIdRef`), takeover/pause/resume bot, Ops reply, audit-logged Correct Action, TMS Reconcile, Brand Settings, Audit Logs.
- **Mandatory eval hooks:** `POST /api/eval/conversations` and `POST /api/eval/conversations/{id}/messages`, gated by `EVAL_ENABLED=true` or `ENABLE_EVAL_ENDPOINTS=true`, never echoes `tms_api_key`.
- **Automation & adapters:** `POST /api/webhooks/ndr`, 6 importable JSONs in `n8n/`, optional config-gated Telegram & Twilio WhatsApp adapters, `Dockerfile`, `docker-compose.yml`.

## Verified Results
- `npm run typecheck`: **PASS** (0 errors)
- `npm run build`: **PASS**
- `npm run deploy:dry-run`: **PASS** (Cloudflare Worker bundle clean)
- `npm test`: **37/37 passed** across 5 test files (TMS/outbox/lost-response, agent/safety/eval contracts, shipment-selection regressions, expiring links/payment simulation/reconciliation/webhook/prompt-injection, rescheduling unavailability/slot guards)
- `npm run eval:harness` (`deterministic_only`, unassisted): **100.0% (300/300)** across EN/Hinglish/HI/TA, `183` rescued, `₹0` AI cost
- **Live TMS sandbox E2E:** Verified `reattempt`, `address` (Tamil), `payment-mode` (Hindi → `PREPAID_PENDING`), `rto` (`RTO_CONFIRMED`), `opt-out`, live PIN check (`560038`/`999999`), exact eval routes, Ops auth, takeover pause/resume
- **Headless Chrome CDP check:** Verified all 4 Ops Queue rows, `Open customer chat` from 2 Ops cases, customer drawer switching, refresh, Back, unknown IDs (no fallback), stale-response race guard, and rescheduling unavailability/missing-slot confirmation guards

## Status
- Remote Cloudflare deployment (`wrangler deploy`), Docker execution, live Gemini/Telegram/Twilio calls, and public GitHub push are **not yet run** (see [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md#5-known-limitations)). Outbound voice bonus is **incomplete**.

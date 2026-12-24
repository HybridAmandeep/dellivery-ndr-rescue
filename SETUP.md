# SETUP.md — Complete Beginner-Friendly Setup & Deployment Guide

Accurate step-by-step runbook for the **actual implemented codebase** of **Dellivery NDR Rescue** (React 19 + Vite + Tailwind CSS v3 + Hono + TypeScript + SQLite / Cloudflare D1 + SSE + optional n8n & Docker). Every path, script, port, and env var below matches the repository directly.

> **Important:** Do **not** open `screens/*.html` directly — those are static Stitch design references with mock AWBs (`DLV-7310-IN`, `DLV-8492-IN`). Always start the real app and visit `http://127.0.0.1:8787/`.

---

## A. Prerequisites

| Software | Tested / Recommended | Required? | Notes |
| --- | --- | --- | --- |
| Operating System | Windows 11 (tested), macOS, Linux | Yes | Commands show Windows PowerShell + macOS/Linux notes |
| Node.js | `v24.21.0` | **Yes** | Required for built-in `node:sqlite` used by `scripts/local-server.ts` and Vitest |
| npm | `11.19.0` | **Yes** | Bundled with Node.js |
| Git | `2.45.1+` | **Yes** | For cloning and version control |
| Docker Desktop | Any modern version | Optional | Only if running `docker-compose.yml` (**not installed/tested** on the build machine) |
| PostgreSQL / Redis | Not required | No | Replaced by SQLite / Cloudflare D1 + durable `tms_writes` outbox (see [ARCHITECTURE.md](./ARCHITECTURE.md)) |
| n8n | `n8nio/n8n:latest` | Optional | Only if running the 6 importable workflow JSONs in `n8n/` |

---

## B. Project Installation

**Windows PowerShell:**
```powershell
git clone <YOUR_PUBLIC_GITHUB_REPO_URL> dellivery-ndr-rescue
cd dellivery-ndr-rescue
npm install
```

**macOS / Linux:**
```bash
git clone <YOUR_PUBLIC_GITHUB_REPO_URL> dellivery-ndr-rescue
cd dellivery-ndr-rescue
npm install
```

If npm warns about blocked install scripts (`esbuild` / `workerd`):
```powershell
npm install-scripts approve workerd esbuild
npm rebuild workerd esbuild
```

---

## C. Environment Variables

Copy `.env.example` to `.dev.vars` (gitignored — never commit real secrets):

**Windows PowerShell:**
```powershell
Copy-Item .env.example .dev.vars
```
**macOS / Linux:**
```bash
cp .env.example .dev.vars
```

| Variable | Purpose | Where It Comes From | Example / Default |
| --- | --- | --- | --- |
| `TMS_BASE_URL` | Dellivery TMS Sandbox API base URL | Official brief | `https://d2fx6o52qv8n2b.cloudfront.net` |
| `TMS_API_KEY` | Dedicated sandbox tenant bearer key | `POST /v1/sandbox/tenants` | `dlv_test_replace_me` |
| `TMS_TENANT_ID` | Optional local tenant label (derived from key hash if blank) | Optional | `""` |
| `EVAL_ENABLED` | Enables `/api/eval/*` (`"true"` / `"false"`) | Set by operator | `false` |
| `ENABLE_EVAL_ENDPOINTS` | Alias for `EVAL_ENABLED` (either `"true"` enables `/api/eval/*`) | Set by operator | `false` |
| `OPS_USERNAME` | Login username for `/ops` | Chosen by operator | `ops` |
| `OPS_PASSWORD` | Login password for `/ops` (and Bearer token for n8n) | Chosen by operator | `replace-with-strong-password` |
| `SESSION_SECRET` | Random 32+ byte secret encrypting stored eval keys | Generate locally | 64 random hex chars |
| `WEBHOOK_SECRET` | Required shared secret for `POST /api/webhooks/ndr` (`X-Webhook-Secret`) | Generate locally | `""` (webhook disabled) |
| `GEMINI_API_KEY` | Optional Google AI Studio key for Gemini 3.5 Flash-Lite fallback | https://aistudio.google.com/ | `""` (deterministic mode works if blank) |
| `REMINDER_DELAY_MINUTES` | Minutes before sending the single follow-up reminder | Configurable | `15` |
| `ESCALATION_AFTER_REMINDER_MINUTES` | Minutes after reminder before escalating to Ops | Configurable | `30` |
| `ALLOWED_ORIGIN` | Allowed local Vite dev origin | Local dev | `http://localhost:5173` |
| `TELEGRAM_BOT_TOKEN` | Optional Telegram Bot adapter token | `@BotFather` | `""` |
| `TWILIO_ACCOUNT_SID` | Optional Twilio WhatsApp Sandbox SID | Twilio Console | `""` |
| `TWILIO_AUTH_TOKEN` | Optional Twilio auth token | Twilio Console | `""` |
| `TWILIO_WHATSAPP_FROM` | Optional Twilio WhatsApp sender (`whatsapp:+14155238886`) | Twilio Console | `""` |

*(No PostgreSQL URL or Redis URL is used in this SQLite/D1 modular monolith.)*

---

## D. TMS Sandbox Setup

1. API docs are at: `https://d2fx6o52qv8n2b.cloudfront.net/`
2. Create a dedicated test tenant and save the key directly into `.dev.vars` **without printing it**:

**Windows PowerShell:**
```powershell
$r = Invoke-RestMethod -Method Post -Uri "https://d2fx6o52qv8n2b.cloudfront.net/v1/sandbox/tenants" -ContentType "application/json" -Body '{"name":"dellivery-ndr-rescue-dev"}'
$key = $r.api_key
$secret = "$([guid]::NewGuid().ToString('N'))$([guid]::NewGuid().ToString('N'))"
$content = (Get-Content .dev.vars -Raw) `
  -replace 'TMS_API_KEY=.*', "TMS_API_KEY=$key" `
  -replace 'SESSION_SECRET=.*', "SESSION_SECRET=$secret"
[System.IO.File]::WriteAllText((Resolve-Path .dev.vars), $content, [System.Text.UTF8Encoding]::new($false))
Write-Output "Saved sandbox key (len=$($key.Length)) and SESSION_SECRET to .dev.vars"
```

3. Verify connectivity without exposing the key:
```powershell
$vars = @{}; Get-Content .dev.vars | ForEach-Object { if ($_ -match '^([^#=]+)=(.*)$') { $vars[$matches[1].Trim()] = $matches[2].Trim() } }
$res = Invoke-RestMethod -Uri "$($vars['TMS_BASE_URL'])/v1/ndr?status=open&page=1&per_page=1" -Headers @{ Authorization = "Bearer $($vars['TMS_API_KEY'])" }
Write-Output "OK: total=$($res.total), fetched=$($res.data.Count)"
```
*Verified endpoint result:* `OK: total=2000, fetched=1`.

---

## E. Database Setup & Migrations

This project uses **SQLite** locally (`data/local-dev.sqlite`) and **Cloudflare D1** in production, with migrations in:
- `migrations/0001_init.sql`
- `migrations/0002_spec_extensions.sql`

- **Local Node 24 runner (recommended on Windows):** `scripts/local-server.ts` automatically creates `data/local-dev.sqlite` and runs both migrations on startup.
- **To safely reset the local dev database:** Stop the server, delete `data/local-dev.sqlite`, and restart `npm start`.
- **Cloudflare D1 local (macOS/Linux, or Windows without App Control blocking `workerd.exe`):**
  ```powershell
  npm run db:migrate:local
  ```
- **Demo / seed data:** On the first visit to `/` (calling `GET /api/chat/demo-cases`) or clicking **Poll TMS & Sweep Reminders** in `/ops`, the app polls real open NDRs from the TMS sandbox automatically.

---

## F. n8n Configuration (Optional Automation Layer)

Six importable workflows live in `n8n/`:
- `01-ndr-ingestion.json`
- `02-customer-message-handling.json`
- `03-reminder-automation.json`
- `04-payment-handling.json`
- `05-tms-synchronization.json`
- `06-human-escalation.json`

Steps when Docker/n8n is available:
1. Start n8n: `docker compose up -d n8n` (UI at `http://localhost:5678`).
2. Set environment variables inside n8n: `APP_BASE_URL` (`http://app:8787` or `http://127.0.0.1:8787`), `WEBHOOK_SECRET` (matching the app), and `OPS_PASSWORD`.
3. In n8n UI → **Workflows → Import from File**, import each JSON from `n8n/`.
4. Toggle **Active** on the workflows you want to run.
5. Test Workflow 1 by posting a sample NDR JSON to `http://localhost:5678/webhook/dellivery-ndr-created`.

*Status: JSON templates created and verified valid JSON; live n8n execution not run locally because Docker/n8n is not installed on this machine.*

---

## G. AI Configuration

- **Default (zero key):** Deterministic multilingual engine works offline across English, Hinglish, Hindi (Devanagari), and Tamil script (`₹0` LLM cost).
- **Optional Gemini 2.5 Flash:** Set `GEMINI_API_KEY` in `.dev.vars` (or `wrangler secret put GEMINI_API_KEY` in production). Ambiguous turns are PII-scrubbed (`scrubForLlm`) before calling `@google/genai` with `responseSchema`.
- Check status at `GET /api/health` (`gemini_configured: true/false`).

---

## H. Customer Communication Setup

- **WhatsApp-style Web Chat (core, works standalone):** Open `http://127.0.0.1:8787/` or `http://127.0.0.1:8787/chat/<AWB>`.
- **Expiring Address Correction Link:** Call `POST /api/chat/conversations/<id>/action-link` `{ "purpose": "address_correction" }` → open `http://127.0.0.1:8787/address/<token>`.
- **Optional Telegram / Twilio WhatsApp Sandbox:** Helpers live in `src/worker/features/messaging-adapters.ts`. Set `TELEGRAM_BOT_TOKEN` or `TWILIO_*` env vars to enable outbound adapter calls. Check readiness via `GET /api/ops/adapters` (Ops-authenticated). *Not tested live against external tokens.*

---

## I. Payment Configuration

**Status: Clearly labeled sandbox simulation.** The TMS sandbox has no live payment gateway.
1. Generate a link via `POST /api/chat/conversations/<id>/action-link` `{ "purpose": "payment" }`.
2. Open `http://127.0.0.1:8787/pay/<token>`.
3. Test all 3 states:
   - **Keep Pending:** order remains `COD`.
   - **Simulate Failed Payment:** records `failed` in `payment_records`; order remains `COD`.
   - **Simulate Verified Payment:** records `verified`, calls TMS `POST /v1/shipments/{awb}/payment-mode` (`{"mode":"prepaid"}`), consumes the token (replay returns `410`).

---

## J. Running the Project Locally

```powershell
# Builds frontend dist/ and starts Hono API + SQLite + 2-minute local cron + SSE
npm start
```
*(Or during active UI work, run `npm run dev` and `npm run dev:web` in two terminals.)*

| Surface | Local URL | Port |
| --- | --- | --- |
| Customer Web Chat | `http://127.0.0.1:8787/` | `8787` |
| Specific Shipment Chat | `http://127.0.0.1:8787/chat/<AWB>` | `8787` |
| Address Correction Link | `http://127.0.0.1:8787/address/<token>` | `8787` |
| Simulated Payment Link | `http://127.0.0.1:8787/pay/<token>` | `8787` |
| Ops Console (protected) | `http://127.0.0.1:8787/ops` | `8787` |
| Ops Case Detail | `http://127.0.0.1:8787/ops/cases/<conversation_id>` | `8787` |
| Health Check | `http://127.0.0.1:8787/api/health` | `8787` |
| Real-Time Ops SSE Stream | `http://127.0.0.1:8787/api/ops/stream` | `8787` |
| Optional n8n (Docker) | `http://localhost:5678/` | `5678` |

---

## K. End-to-End Manual Testing Flow

1. Visit `http://127.0.0.1:8787/` — select a demo shipment via **Switch** (top right).
2. Switch language (`Auto / English / Hinglish / हिंदी / தமிழ்`) and verify AWB & COD amount remain unchanged.
3. Send a reschedule request (`Tomorrow morning please`) → verify **Confirm / Edit / Cancel** appears *before* any TMS write.
4. Click **Confirm** → verify `tms_writes` shows `confirmed` and status reads **Scheduled — not yet delivered**.
5. Test Address Correction with PIN `999999` (rejected) vs `560038` (serviceable).
6. Test `STOP` on a throwaway sandbox NDR → 1 opt-out confirmation, subsequent messages receive 0 replies.
7. Sign in at `http://127.0.0.1:8787/ops` using `OPS_USERNAME` / `OPS_PASSWORD` from `.dev.vars`.
8. Click any Ops Queue row → confirm URL, AWB, and brand match; click **Take Over / Pause Bot** → confirm **BOT PAUSED** banner suppresses bot replies.
9. Click **Audit Logs** and check KPI strip (`● Live SSE`, estimated RTO savings clearly labeled estimated).

---

## L. Automated Testing & Evaluation

```powershell
npm run typecheck
npm run build
npm test
```

Run the 300-conversation eval harness (dataset stored **outside** the repo):
```powershell
$env:SAMPLE_CONVERSATIONS_PATH = "<path-to>\sample_conversations.jsonl"
npm run eval:harness
```
See [docs/TESTING_AND_EVALS.md](./docs/TESTING_AND_EVALS.md) for measured results (`300/300` deterministic-only).

Call the mandatory evaluation endpoints (requires `EVAL_ENABLED=true` or `ENABLE_EVAL_ENDPOINTS=true`):
```powershell
# 1. Start evaluation conversation
curl -X POST http://127.0.0.1:8787/api/eval/conversations `
  -H "Content-Type: application/json" `
  -d '{"awb":"<SANDBOX_AWB>","tms_api_key":"<SANDBOX_KEY>"}'

# 2. Send customer message
curl -X POST http://127.0.0.1:8787/api/eval/conversations/<conversation_id>/messages `
  -H "Content-Type: application/json" `
  -d '{"text":"Tomorrow morning please"}'
```

---

## M. Deployment

- **Cloudflare Workers + D1 (`wrangler.jsonc`):** Run `npx wrangler login`, `npx wrangler d1 create dellivery-ndr-rescue-db` (put returned `database_id` in `wrangler.jsonc`), `npm run db:migrate:remote`, `npx wrangler secret put TMS_API_KEY` / `OPS_PASSWORD` / `SESSION_SECRET`, then `npm run build && npx wrangler deploy`. Rollback: `npx wrangler rollback`. `npm run deploy:dry-run` verified; remote deploy **pending user approval**.
- **Docker Compose (`Dockerfile`, `docker-compose.yml`):** Ready to run via `docker compose up --build -d` (app on `:8787`, optional n8n on `:5678`). Requires Docker installed (**not run on this machine**).
- HTTPS is automatic on Cloudflare Workers; terminate TLS via reverse proxy/tunnel for self-hosted Docker before registering public webhooks.

---

## N. Troubleshooting

| Symptom | Cause / Fix |
| --- | --- |
| Browser shows `DLV-7310-IN` or `DLV-8492-IN` | You opened static `screens/*.html` instead of the running React app. Run `npm start` and open `http://127.0.0.1:8787/`. |
| `wrangler d1 ... --local` fails with `spawn UNKNOWN` | Windows Application Control blocks `workerd.exe`. Use `npm start` (`scripts/local-server.ts`) locally. |
| `404` on `/api/eval/*` | Set `ENABLE_EVAL_ENDPOINTS=true` (or `EVAL_ENABLED=true`) in `.dev.vars` and restart. |
| `401` on `/api/ops/*` | Log in via `/ops` or send `Authorization: Bearer <OPS_PASSWORD>`. |
| `429` or `500` from TMS sandbox | Normal sandbox behavior. Outbox persists payload + `Idempotency-Key` and marks `needs_retry`; use **Reconcile with TMS** in Case Detail or wait for the 2-minute sweep. |
| `EADDRINUSE` on port `8787` | Stop the existing Node process or run with `$env:PORT=8788; npm start`. |
| `.dev.vars` first key missing on Windows | PowerShell `Set-Content -Encoding utf8` adds a BOM; use `[System.IO.File]::WriteAllText(..., [System.Text.UTF8Encoding]::new($false))` (and `local-server.ts` strips BOM automatically). |
| SSE badge shows `○ Polling` | Check Ops session cookie and server logs; the queue still refreshes manually and on actions. |
| `GET /api/ops/stream` / `POST /api/chat/...` fails after DB schema change | Delete `data/local-dev.sqlite` (dev only) and restart `npm start` so both migrations re-run. |

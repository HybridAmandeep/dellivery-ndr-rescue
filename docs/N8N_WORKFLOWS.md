# n8n Workflows

Six importable n8n workflow definitions are provided under [n8n/](../n8n). **n8n acts solely as the automation trigger layer** — all business rules, validation, state transitions, opt-outs, and idempotent TMS writes remain inside the backend orchestrator.

| File | Trigger | Backend Endpoint Called | Purpose |
| --- | --- | --- | --- |
| `01-ndr-ingestion.json` | Webhook (`POST /webhook/dellivery-ndr-created`) | `POST /api/webhooks/ndr` → `POST /api/chat/conversations` | Ingest, validate, dedupe NDR & open conversation |
| `02-customer-message-handling.json` | Webhook (`POST /webhook/dellivery-customer-message`) | `POST /api/chat/conversations/{id}/messages` | Route external customer messages into orchestrator |
| `03-reminder-automation.json` | Schedule (every 5 min) | `POST /api/ops/poll-now` | Trigger single-reminder sweep (respects opt-out & takeover) |
| `04-payment-handling.json` | Webhook (`POST /webhook/dellivery-payment-verified`) | `POST /api/action-links/{token}/pay` | Process verified simulated payment callback |
| `05-tms-synchronization.json` | Schedule (every 10 min) | `GET /api/ops/queue` → `POST /api/ops/poll-now` | Poll TMS updates & replay retryable outbox entries |
| `06-human-escalation.json` | Webhook (`POST /webhook/dellivery-escalate`) | `POST /api/ops/cases/{id}/takeover` | Pause AI agent & assign case for human handling |

## Required n8n Environment Variables
- `APP_BASE_URL` (e.g., `http://127.0.0.1:8787` or `http://app:8787` in Docker Compose)
- `WEBHOOK_SECRET` (matches backend `WEBHOOK_SECRET`)
- `OPS_PASSWORD` (matches backend `OPS_PASSWORD` for protected Ops endpoints)

> Note: Workflows are valid importable JSON templates; n8n itself is not installed on the local build machine, so live n8n execution must be tested after starting n8n (e.g., via `docker compose up n8n`).

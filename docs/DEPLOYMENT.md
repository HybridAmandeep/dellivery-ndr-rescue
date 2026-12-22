# Deployment Guide

Two deployment options are prepared (choose **one**; do not run both against the same production tenant):

## Option 1: Cloudflare Workers + D1 SQLite (Recommended for Zero-Ops Pilot)
Configured in [wrangler.jsonc](../wrangler.jsonc):
- Serves built React SPA from `dist/` via Workers Static Assets (`run_worker_first: ["/api/*"]`).
- Runs `*/2 * * * *` Cron Trigger for polling, outbox retries, and single-reminder sweep.
- Commands:
  ```powershell
  npx wrangler login
  npx wrangler d1 create dellivery-ndr-rescue-db
  # Put returned database_id into wrangler.jsonc
  npm run db:migrate:remote
  npx wrangler secret put TMS_API_KEY
  npx wrangler secret put OPS_PASSWORD
  npx wrangler secret put SESSION_SECRET
  npm run build
  npx wrangler deploy
  ```
- Note: Enable remote eval routes only during evaluation via `ENABLE_EVAL_ENDPOINTS="true"` or `EVAL_ENABLED="true"` in `wrangler.jsonc` `vars`.
- Status: **`wrangler deploy --dry-run` verified** (`Total Upload` clean); remote deployment **pending user approval**.

## Option 2: Docker & Docker Compose (Node 24 + Optional n8n)
Configured in [Dockerfile](../Dockerfile) and [docker-compose.yml](../docker-compose.yml):
- Runs the exact same Hono app (`scripts/local-server.ts`) + persistent SQLite volume (`ndr_data:/app/data`) on port `8787`.
- Starts optional `n8n` container on port `5678` with `./n8n` mounted read-only at `/workflows`.
- Command:
  ```bash
  docker compose up --build -d
  ```
- Status: **Config prepared; NOT executed locally** because Docker is not installed on this Windows machine.

## Health Check & Rollback
- Health: `GET /api/health` → `{ ok: true, db: true, tms_configured: true, ... }`
- Cloudflare rollback: `npx wrangler rollback` (note: D1 data/migrations are not automatically rolled back).
- HTTPS is automatic on `*.workers.dev`; for self-hosted Docker, terminate TLS via Caddy, Nginx, or Cloudflare Tunnel before exposing webhooks publicly.

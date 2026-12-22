# Known Limitations

1. **Stack adaptation (no Docker / PostgreSQL / Redis / n8n locally):** Docker, PostgreSQL, Redis, and n8n are not installed on this Windows development machine. The working modular monolith uses **SQLite / Cloudflare D1 + in-process SSE + Cron Triggers** instead. `Dockerfile`, `docker-compose.yml`, and 6 importable `n8n/*.json` workflows are provided as ready-to-run configs, **not** executed locally.
2. **Windows Application Control blocks `workerd.exe`:** Local `wrangler dev` / `wrangler d1 migrations apply --local` fail with `spawn UNKNOWN` on this machine. Local dev runs the exact same Hono app (`src/worker/index.ts`) on Node 24 via `scripts/local-server.ts`. Cloudflare's edge runtime executes `src/worker/index.ts` directly.
3. **Simulated payment gateway:** The TMS sandbox does not process real UPI/card payments. `/pay/:token` is a **clearly labeled sandbox simulation** — opening the link never marks an order prepaid; only an explicit verified simulation outcome updates `payment_records` and calls TMS `payment-mode: prepaid`.
4. **No real slot-capacity check in sandbox:** The TMS sandbox validates IST dates (today..+3, no Sundays) and `morning | afternoon | evening` slots, not courier route capacity.
5. **Gemini API key not configured locally:** `@google/genai` (`gemini-2.5-flash`) structured fallback is implemented and wired, but live Gemini API calls have not been verified because `GEMINI_API_KEY` is blank.
6. **Optional messaging adapters untested live:** Telegram Bot and Twilio WhatsApp Sandbox adapters (`src/worker/features/messaging-adapters.ts`) are config-gated and not exercised against live tokens.
7. **Outbound voice bonus incomplete:** Not implemented; no sandbox telephony channel exists.
8. **Static Stitch exports in `screens/`:** Preserved untouched as design references (they contain hardcoded `DLV-7310-IN` / `DLV-8492-IN` mockups). Always open the running React app (`http://127.0.0.1:8787/` or `/ops`), not `screens/*.html`.
9. **Single-isolate SSE:** In-process SSE (`GET /api/ops/stream`) broadcasts instantly within a single Node process or Worker isolate; multi-isolate edge deployments rely on periodic refresh/poll for cross-isolate events.
10. **Remote deployment & public GitHub repo pending approval:** `wrangler deploy` and `git push` have not been run yet.

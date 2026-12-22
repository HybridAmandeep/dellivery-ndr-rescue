# Architecture

## System Overview

Dellivery NDR Rescue is a **modular monolith** built in TypeScript for a five-day solo pilot, prioritizing deterministic safety, idempotent TMS integration, and easy explainability.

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

## Technology Stack Rationale (vs. Recommended Reference Stack)

Section 4 of the brief explicitly allows adapting the stack when needed for a five-day pilot with documented reasons:

| Layer | Reference Stack | Implemented Stack | Why |
| --- | --- | --- | --- |
| Frontend | Next.js + shadcn/ui | **React 19 + Vite + Tailwind CSS v3** | Preserves all 5 exported Stitch HTML design references pixel-for-pixel; zero SSR/hydration complexity; builds in ~2s. |
| Backend | Node.js + TypeScript | **Hono + TypeScript** (`src/worker/index.ts`) | Single app runs both on Cloudflare Workers and locally on Node 24 (`scripts/local-server.ts`). |
| Database / ORM | PostgreSQL + Prisma | **SQLite / Cloudflare D1** (raw parameterized SQL) | Zero external DB service required; Docker & PostgreSQL are not installed on the target dev machine; transactional unique constraints handle dedupe/idempotency cleanly. |
| Jobs / Queues | Redis + BullMQ | **Cloudflare Cron Triggers (`*/2 * * * *`) + SQLite `tms_writes` outbox** | Durable persistence before send replaces transient queue state; zero Redis dependency. |
| Automation | n8n | **6 importable JSONs in `n8n/`** | Ready to import into n8n (`docker-compose.yml` includes optional `n8n`); backend stays the sole state & decision engine. |
| Real-time | WebSocket / SSE | **Server-Sent Events (`GET /api/ops/stream`)** | Native browser `EventSource`, reconnects cleanly, zero WebSocket infrastructure needed. |
| AI | Gemini / OpenAI | **`@google/genai` (`gemini-2.5-flash`) + deterministic fallback** | Works offline/without API key with high deterministic recall; optional Gemini JSON schema handles ambiguous phrasing. |

## Core Safety Boundaries

1. **No direct AI writes:** The LLM/extractor only returns structured intent JSON. All writes pass through deterministic validation (IST date rules, PIN serviceability, explicit customer confirmation, brand `allowed_actions`) and the `tms_writes` outbox.
2. **Tenant isolation:** Every operational row carries `tenant_id`. Eval traffic runs under isolated `eval_<hash>` tenant IDs so it never pollutes the default Ops queue.
3. **Separate status models:** `shipments.status` (recovery outcome) is distinct from `shipments.tms_status` (verified TMS state), and scheduled re-attempts are **never** counted as delivered.

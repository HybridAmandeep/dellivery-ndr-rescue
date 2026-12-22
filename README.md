# Dellivery NDR Rescue

A multilingual delivery recovery platform that helps resolve failed delivery attempts through conversational support and reliable updates to a transport management system (TMS).

## Overview

Failed first-attempt deliveries create repeat work for operations teams and increase return-to-origin (RTO) costs. Dellivery NDR Rescue automates customer outreach, gathers confirmed recovery preferences, and provides an operations console for monitoring and human intervention.

The platform uses deterministic conversation handling with optional Gemini fallback for ambiguous requests. TMS changes require explicit customer confirmation and are recorded in an auditable shipment timeline.

## Features

- Customer-facing chat in English, Hindi, Hinglish and Tamil, with automatic language detection and manual language selection.
- Delivery rescheduling, address correction with PIN serviceability validation, prepaid payment simulation, and confirmed RTO outcomes.
- Reliable TMS integration with pagination, rate limiting, retries, persistent idempotency keys and lost-response reconciliation.
- Operations dashboard with live queue updates, filters, shipment history, metrics, human takeover and brand-level settings.
- Expiring, single-use customer action links; PII masking, opt-out handling and prompt-injection safeguards.
- Optional n8n workflows and messaging adapters.


## Reviewer Access (Sandbox Demo)

Operations console: `/ops`

- Username: `ops`
- Password: `dellivery-ops-dev-change-me`

These public demo credentials are intended only for the isolated evaluation sandbox. No real customer data or production credentials should be used.

## Architecture

```text
TMS NDR events → Agent orchestrator → Customer chat
                       ↓
               Confirmed action
                       ↓
              Idempotent TMS update
                       ↓
                Operations console
```

**Stack:** React, Vite, Tailwind CSS, TypeScript, Hono, SQLite, Cloudflare D1 and Workers. Optional integrations: Gemini, n8n, Telegram and Twilio.

## Getting Started

Requirements: Node.js 24 and npm.

```powershell
npm install
if (-not (Test-Path .dev.vars)) { Copy-Item .env.example .dev.vars }
npm start
```

Configure the TMS sandbox credentials, operations credentials and session secret in `.dev.vars` before starting. Never commit real credentials. See [SETUP.md](./SETUP.md) for the complete setup and deployment instructions.

- Customer chat: http://127.0.0.1:8787/
- Operations console: http://127.0.0.1:8787/ops
- Health check: http://127.0.0.1:8787/api/health

The `screens/` directory contains static design references. The running application is the React frontend served by the project server.

## Evaluation API

Enable evaluation routes with `EVAL_ENABLED=true` or `ENABLE_EVAL_ENDPOINTS=true`.

- `POST /api/eval/conversations`
- `POST /api/eval/conversations/{id}/messages`

See [API documentation](./docs/API_AND_N8N.md) for request and response contracts.

## Testing

```powershell
npm run typecheck
npm run build
npm test
npm run eval:harness
npm run deploy:dry-run
```

Latest reported results from local verification:

| Check | Result |
|---|---|
| TypeScript and production build | Passed |
| Automated tests | 37/37 passed |
| Sample conversation evaluation, deterministic mode | 300/300 correct outcomes |
| Sample conversations classified as rescued | 183 |
| Cloudflare deployment dry-run | Passed |

Sandbox end-to-end tests covered rescheduling, address correction, payment-mode changes, RTO, opt-out, PIN validation and human takeover. Browser tests covered shipment selection and explicit delivery confirmation. These are sandbox results, not real delivery outcomes.

## Documentation

- [Setup and deployment](./SETUP.md)
- [Discovery and scope](./docs/discovery.md)
- [Architecture and limitations](./docs/ARCHITECTURE.md)
- [API and automation workflows](./docs/API_AND_N8N.md)
- [Testing and evaluation](./docs/TESTING_AND_EVALS.md)
- [Walkthrough](./docs/walkthrough.md)

## Current Status

Local application and TMS sandbox workflows are implemented. Production deployment and live external AI/messaging integrations require further verification. Payment processing is a sandbox simulation, and outbound voice calling is not implemented. RTO savings are estimates; a scheduled re-attempt does not indicate that a parcel was delivered.

## Author

Amandeep Kumar · [GitHub](https://github.com/HybridAmandeep)

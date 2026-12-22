# Security & Privacy

- **Authentication:** Ops routes (`/api/ops/*` except login/logout/me) require an `HttpOnly`, `SameSite=Lax` session cookie (with `Secure` on HTTPS) or constant-time `Authorization: Bearer <OPS_PASSWORD>`. Unauthenticated requests return `401`.
- **Constant-time comparisons:** `safeTimingEqual` is used for Ops credentials and `X-Webhook-Secret`.
- **Tenant isolation:** Every database row includes `tenant_id`. Automated evaluation keys create isolated `eval_<sha256_prefix>` tenants; raw eval API keys are AES-GCM encrypted (`v1:`) at rest using `SESSION_SECRET` and **never** echoed or logged.
- **PII protection:**
  - Customer phone numbers are masked (`******1521`) in all UI/API view models.
  - `scrubForLlm()` removes phones, emails, UPI IDs, card numbers, street/house lines, customer names, and API keys before LLM prompts.
  - `redactPii()` runs in global error handlers, TMS client errors, and logs.
- **Expiring action links:** `POST /api/chat/conversations/:id/action-link` generates 192-bit random tokens (`crypto.getRandomValues`), stores only the SHA-256 hash, expires after 24 hours, and marks `used_at` on completion (replays return `410 Gone`).
- **Payment safety:** Simulated payment links never request OTPs, card numbers, UPI PINs, or banking credentials. Opening a payment link never marks an order prepaid.
- **Prompt-injection defense:** `detectPromptInjection()` blocks instruction overrides, prompt/secret extraction, and data-dump requests before extraction or tool handling.
- **Secrets management:** `.dev.vars`, `.env`, `*.jsonl`, `*.zip`, and `data/` are gitignored. Use `.env.example` as the template.
- **Audit logs:** Security-sensitive operations (`ndr_ingested`, `address_updated`, `simulated_payment_verified`, `tms_reconciled`) are recorded in `audit_logs`.
- **Commercial guardrails:** Agent never promises refunds, discounts, cashback, or free delivery.

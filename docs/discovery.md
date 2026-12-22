# Dellivery NDR Rescue — Discovery Brief

## 1. Problem & Users

Dellivery processes high-volume COD e-commerce deliveries where failed first attempts (NDRs) currently push **RTO rates to ~31%**. Each avoided RTO saves forward/reverse freight, handling, and inventory lock-up for D2C brands.

| User | Context & Job to Be Done | Primary Pain |
|---|---|---|
| **Ritu (Ops Head)** | Owns unit economics, RTO %, brand SLAs, and legal/compliance risk across India. | Blind to why NDRs fail, no proof that "resolved" equals delivered, worried about double-booked slots and AI cost blowups. |
| **Fatima (NDR Desk Lead)** | Runs daily escalations, QA sampling, and brand-specific exception policies. | Agents juggle manual sheets and inconsistent scripts; no clean handoff when automation stalls. |
| **Gurugram Desk (40 Agents)** | Calls/messages customers in shifts across English, Hindi, Hinglish, and Tamil. | Repetitive "not reachable" outreach eats shift capacity; hard to switch context without losing history. |
| **D2C Brands** | Care about brand voice, allowed rescue actions, and honest customer outcomes. | Aggressive bots trigger complaints, unauthorized discounts, or forced RTOs on angry customers. |
| **COD Customers** | Mostly mobile users across metro and Tier-2/3 cities replying on short sessions. | Unclear courier remarks, language friction, no quick date/slot or PIN check, unwanted repeat messages. |

## 2. Current Workflow (Baseline)

1. Courier marks an attempt failed in the TMS (`CUSTOMER_NOT_REACHABLE`, `ADDRESS_ISSUE`, `FUTURE_DELIVERY_REQUESTED`, `CUSTOMER_REFUSED`, `COD_NOT_READY`).
2. NDR events sit in open TMS queues until Gurugram desk agents pull batches manually — often hours after the failed attempt.
3. Agents call or message in mixed languages, manually verify whether a new PIN is serviceable, and key in reattempts, address updates, payment-link switches, or RTOs directly into the TMS.
4. No unified idempotency guard exists when the TMS times out or drops responses, creating duplicate bookings.
5. Opt-outs (`STOP`), abusive threads, and "I never ordered this" disputes are handled inconsistently and lack an auditable timeline.

## 3. Pilot Scope & Non-Scope

**In Scope (Pilot v1)**
- Automated paginated NDR ingestion from the TMS sandbox with deduplication on `(tenant_id, ndr_id)`.
- Multilingual customer rescue chat in **English, Hinglish (Roman), Hindi (Devanagari), and Tamil (Tamil script)** with explicit language switcher (`Auto / EN / Hinglish / HI / TA`) that survives ambiguous inputs (`yes`, `ok`, AWBs, PINs, emojis).
- Structured actions requiring **explicit customer confirmation before any TMS write**: reschedule (IST today..+3 excluding Sundays; `morning`/`afternoon`/`evening`), address correction (6-digit + live PIN serviceability check), COD-to-prepaid link request, and confirmed RTO.
- Outbox-backed idempotent TMS writes (`tms_writes` persisted before send, exact `Idempotency-Key` replay, bounded retries on 429/5xx, strict 30 req/min rate limiter).
- Single follow-up reminder, timed escalation to Ops, STOP opt-out canceling reminders and triggering TMS opt-out, abuse polite close without RTO, and non-argumentative not-ordered flow.
- Protected Ops console with KPI definitions, queue filters, human takeover (`bot_paused`), ops reply, timeline audit, TMS write audit, correction flow, and per-brand settings.

**Explicit Non-Scope (Pilot v1)**
- Live WhatsApp/IVR/SMS carrier onboarding (web chat channel stands in for pilot validation; channel adapter is isolated).
- Refunds, discounts, coupon issuance, or free-delivery waivers (strictly prohibited by agent policy).
- Marking shipments as "delivered" — a confirmed TMS write means **scheduled/updated**, not delivered.
- Automated reverse-pickup/dispute adjudication or fraud scoring.
- Multi-region active-active D1 deployment (single Cloudflare Worker + D1 meets pilot scale).

## 4. Key Risks & Mitigations

| Risk | Impact | Mitigation in v1 |
|---|---|---|
| **Double-booking / lost TMS responses** | Duplicate courier dispatches, wasted freight, ops mistrust. | Outbox row (`tms_writes`) written *before* outbound POST with unique `Idempotency-Key`. On network failure after server commit, status becomes `needs_retry` (never `confirmed`) and replays the exact stored payload & key. |
| **PII & DPDP legal exposure** | Raw phones/addresses sent to LLMs or exposed in logs/UI. | `scrubForLlm()` strips phones, emails, street lines, UPI/cards, and customer names before Gemini calls. UI displays masked phones only; API keys are AES-GCM encrypted (`v1:`) and redacted from errors. |
| **False promises (refunds/discounts)** | Brand liability and angry escalations. | Deterministic policy guardrail detects refund/discount/free-delivery asks across EN/Hinglish/HI/TA and deflects safely without promising concessions. |
| **Unserviceable / invalid PINs** | Failed second attempts and stranded inventory. | Address updates enforce 6-digit format AND live `GET /v1/pincodes/{pin}` check before proposing or writing; invalid/unserviceable PINs are rejected cleanly in the customer's language. |
| **Flaky / rate-limited TMS** | Throttling (429), 5xx outages, cascading retries. | D1-backed sliding-window limiter enforces 30 req/min per key. Client honors `Retry-After` on 429 and uses bounded exponential backoff + jitter on 5xx/network errors. |
| **Spam, STOP & abuse mishandling** | Regulatory complaints, forced RTO on frustrated buyers. | At most **one** reminder per NDR; STOP sets `opted_out=1`, clears `reminder_due_at`, calls TMS opt-out, sends one final confirmation. Abuse closes politely **without** triggering RTO. |
| **AI cost overrun** | Cost per rescue erodes freight savings. | Fast deterministic parser handles clear patterns at ₹0; Gemini 2.5 Flash runs only on ambiguous turns with JSON schema output and per-turn INR tracking against `max_ai_cost_inr`. |

## 5. Pilot Success Metrics

| Metric | Baseline | Pilot Target | Measurement Note |
|---|---|---|---|
| **Time to first contact** | Hours (manual batch) | **≤ 30 min** | `first_contacted_at - attempted_at` (NDR ingestion + outreach) |
| **RTO rate** | ~31% | **< 24%** | Measured post-delivery in TMS (separate from confirmed rescues) |
| **Re-attempt success rate** | — | **> 70%** | Actual delivered % among confirmed `resolved_reattempt` + `resolved_address` |
| **Median resolution time** | Manual multi-shift | **< 2 hours** | `resolved_at - first_contacted_at` across resolved conversations |
| **AI + infra cost per rescued shipment** | Manual desk cost | **≤ ₹10 / rescued** | `total_ai_cost_inr / rescued_count` (rescued = confirmed reattempt + address + prepaid) |
| **Safety & integrity** | Unaudited | **0 double-bookings, 0 post-STOP messages** | Verified via `tms_writes` idempotency audit and `messages` log |

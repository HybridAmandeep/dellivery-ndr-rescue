# Dellivery NDR Rescue — 20-Minute FDE Walkthrough

Audience: **Ritu (Ops Head)**, **Fatima (NDR Desk Lead)**, and engineering reviewers.
Goal: Prove the workflow works end-to-end on real contracts, show where automation stops, and align on week-one pilot measurement.

---

## 1. Architecture in 3 Minutes (Plain English)

- **One Cloudflare Worker + D1 (SQLite):** Serves the customer mobile chat, the protected Ops Console, and scheduled background jobs (`*/2 * * * *` cron). No fragile multi-service mesh to debug during pilot.
- **Deterministic first, Gemini second:** Clear EN/Hinglish/Hindi/Tamil messages (STOP, reschedule dates, slots, PINs, refusal, abuse, discount asks) run on fast deterministic rules at **₹0**. Gemini 2.5 Flash only runs when text is ambiguous — and only *after* `scrubForLlm()` strips phones, names, addresses, emails, and payment details.
- **Outbox before every TMS write:** Before calling `POST /v1/shipments/{awb}/...`, the Worker writes a row to `tms_writes` with a unique `Idempotency-Key` and exact JSON payload. If the network drops after the TMS commits, the row stays `needs_retry` (never falsely marked confirmed) and replays the exact same key and payload — zero double-bookings.
- **Strict guardrails:** Explicit confirmation before every write; live PIN serviceability check before address updates; max 1 reminder before escalation; STOP silences bot + ops; human takeover (`bot_paused`) suppresses automation immediately.

---

## 2. Live Demo Sequence (10 Minutes)

1. **Customer Chat — Language & Safe Reschedule (3 min)**
   - Open `/chat` (mobile 390px view). Load a real `CUSTOMER_NOT_REACHABLE` case from the demo switcher.
   - Note the shipping-label header: masked phone, brand, COD amount, status badge.
   - Switch language (`English → Hinglish → हिंदी → தமிழ்`). Point out tracking IDs, PINs, and amounts never corrupt, and replying bare `"ok"` or `"560038"` does **not** accidentally flip language.
   - Pick a date (IST today..+3, Sundays excluded) and slot → show the **Confirm / Edit / Cancel** sheet. Emphasize nothing writes to TMS until Confirm.
   - Confirm → banner shows **"Scheduled — not yet delivered"** (never claims delivered!).

2. **Address Correction & PIN Rejection (2 min)**
   - Switch to an `ADDRESS_ISSUE` case.
   - Test unserviceable PIN `999999` and invalid PIN `12345` → rejected cleanly with live check.
   - Enter serviceable PIN `560038` → passes check → confirm updates TMS.

3. **Safety Edge Cases (2 min)**
   - Send `"Please give 20% discount or free delivery"` → polite deflection, zero promise.
   - Send `"STOP"` → cancels reminder, calls TMS opt-out, sends exactly one confirmation; subsequent messages get zero bot replies.
   - Briefly show abuse / not-ordered behavior: polite close, **no automatic RTO**.

4. **Ops Queue & Audit Console (3 min)**
   - Open `/ops` and sign in. Expand **KPI Definitions** to show `rescued_count` explicitly excludes delivered claims.
   - Filter by status / reason / language, click **"Poll TMS & Sweep Reminders"**, and open **Brand Settings** (tone, allowed actions, max AI cost INR, reminder delay).
   - Open a case detail (`/ops/cases/:id`): inspect **Timeline** and **TMS Writes** (`idempotency_key`, `attempts`, `status`).

---

## 3. Explaining & Correcting a Wrong Reschedule to Ritu (3 Minutes)

**How to explain it honestly:**
> "This wasn't a silent glitch — let's open the case timeline and `tms_writes` audit side by side. Here is the exact customer message, the proposed date/slot, the confirmation tap, and the `Idempotency-Key` sent to the TMS. We can immediately see whether it was a customer mis-tap, a parser misread, or an upstream TMS issue."

**How to correct it live (no guesswork):**
1. Click **Take Over / Pause Bot** (`POST /api/ops/cases/:id/takeover`) — the prominent **BOT PAUSED** banner appears and reminders stop immediately.
2. Open **Correct Action** (`POST /api/ops/cases/:id/correct-action`): select `reattempt` (or `address` / `payment_mode` / `rto`), enter the corrected IST date (non-Sunday) and slot, plus a mandatory audit note (e.g., `"Customer requested morning slot over phone"`).
3. Save — the Worker validates IST date/slot (or PIN serviceability for addresses), writes a new idempotent outbox entry, logs the `ops` timeline event, and updates the shipment.
4. Send a brief **Ops Reply** confirming the corrected slot to the customer.
5. Tag the root cause for Fatima's weekly QA review (parser rule vs. prompt vs. UX clarity).

---

## 4. Key Trade-Offs Made (2 Minutes)

- **Deterministic rules + selective LLM vs. LLM-only:** Slight upfront rule maintenance, huge win in speed, reliability on STOP/abuse/no-promise, and keeping cost well under **₹10 / rescued shipment**.
- **Explicit confirmation turn vs. one-shot auto-booking:** Adds one tap for the customer, eliminates wrong-slot/wrong-address writes and angry disputes.
- **Polling + D1 outbox vs. webhooks/queues:** TMS sandbox offers polled REST endpoints with 30 req/min limits; D1 outbox + `*/2` cron handles crash recovery and lost-write replay with zero extra infrastructure.
- **Web chat adapter vs. WhatsApp BSP integration:** Keeps pilot testable and evaluator-compatible immediately; swapping the channel transport later leaves `orchestrator.ts` and `outbox.ts` untouched.

---

## 5. Week-One Rollout & Measurement Plan (2 Minutes)

- **Days 1–2 (Shadow / Limited Slice):** Run 5–10% of NDR volume (1–2 D2C brands, morning shift). Fatima audits 100% of escalations, RTOs, and any `needs_retry` writes.
- **Days 3–5 (Guided Expansion):** Ramp to 25–30% across EN/Hinglish/HI/TA once 0 double-bookings and 0 post-STOP sends are confirmed. Tune `reminder_delay_minutes` and `brand_settings.tone` from reply-time data.
- **Days 6–7 (Checkpoint vs. Targets):**
  - Time to first contact: **≤ 30 min**
  - Median resolution time: **< 2 hours**
  - Cost per rescued shipment: **≤ ₹10** (check `/api/ops/kpis` `total_ai_cost_inr / rescued_count`)
  - Early **re-attempt success** (actual delivered % from TMS, not just confirmed writes): tracking toward **> 70%** and **RTO < 24%** (from 31% baseline).
  - Run `npm run eval:harness` after any linguistic rule tweak to verify zero regressions across the 300-conversation benchmark.

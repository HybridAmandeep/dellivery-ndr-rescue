# Hybrid AI Agent

## Design Principle
LLM understanding + **deterministic backend validation**. The model can never invoke TMS write endpoints directly.

1. **PII Scrubbing (`src/worker/agent/pii.ts`):** Strips phone numbers, emails, UPI IDs, card numbers, street/house lines, customer names, and API keys before calling Gemini.
2. **Prompt-Injection Defense (`src/worker/agent/injection-guard.ts`):** Blocks attempts to override rules, reveal prompts/API keys, or dump customer records before extraction.
3. **Language & Script Detection (`src/worker/agent/language.ts`):**
   - Devanagari → Hindi (`hi`), Tamil script → Tamil (`ta`), Roman Hindi markers → Hinglish (`hinglish`), English → `en`.
   - Never flips language on ambiguous replies (`yes`, `no`, `ok`, AWBs, 6-digit PINs, emojis).
   - Manual selector (`Auto / English / Hinglish / हिंदी / தமிழ்`) overrides auto-detection and persists per conversation.
4. **Structured Extraction (`src/worker/agent/extractor.ts`):**
   - Fast deterministic rules handle clear intents with `₹0` LLM cost.
   - When `GEMINI_API_KEY` is configured and input is ambiguous (and conversation is under `brand_settings.max_ai_cost_inr`), calls `@google/genai` `gemini-2.5-flash` with `responseMimeType: "application/json"` and `responseSchema`.
   - Output fields: `intent`, `date`, `slot`, `line1`, `landmark`, `city`, `pincode`, `reason`, `confidence`, `costInr`.
5. **Guardrails (`src/worker/agent/orchestrator.ts`):**
   - Exact standalone `STOP` opts out immediately, cancels reminders, calls TMS opt-out, replies **once**, then stays silent.
   - Abuse closes politely (`closed_polite`) **without** assuming RTO.
   - Refund/discount/free-delivery requests trigger a polite **no-promise** deflection.
   - "Did not order" never argues; requires explicit confirmation before RTO.
   - IST date validation (today..+3 days, skips Sundays) and `morning | afternoon | evening` slots only.
   - Address updates validate 6-digit PIN format **and** live TMS `/v1/pincodes/{pincode}` serviceability before proposing or writing.
   - Two-step confirmation is mandatory before every `reattempt`, `address`, `payment_mode`, and `rto` write.

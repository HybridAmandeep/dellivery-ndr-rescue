# Testing & Evaluation Report

## Automated Test Suite (Vitest)
```powershell
npm run typecheck
npm run build
npm test
npm run deploy:dry-run
```

| Test File | Tests | Key Coverage |
| --- | --- | --- |
| `tests/tms-and-outbox.test.ts` | 9 | 30/min rate limit, `429 Retry-After`, `5xx` backoff + jitter, PII error redaction, pagination/dedupe, outbox persistence before send, **lost-write-response idempotency**, `retryPendingWrites`, `4xx` permanent failure, single reminder + escalation + takeover/opt-out suppression |
| `tests/agent-and-safety.test.ts` | 13 | EN/Hinglish/HI/TA script detection, no flip on ambiguous tokens, manual override, IST today..+3 excluding Sundays across UTC midnight, PIN rejection, PII scrubbing, `STOP` opt-out, abuse close without RTO, no-order, no-promise, exact `/api/eval/*` contracts (`404` when disabled) |
| `tests/shipment-selection.test.ts` | 4 | 4 distinct Ops rows → unique `conversation_id`s & exact details, `404` unknown Ops ID, no `ndrPage.data[0]` fallback, no hardcoded Stitch preview AWBs + stale-response race guards |
| `tests/spec-extensions.test.ts` | 6 | `ENABLE_EVAL_ENDPOINTS=true` alias, prompt-injection defense, single-use expiring address link + PIN + replay `410`, simulated payment link safety, **reconcile after lost write response (0 duplicate POSTs)**, webhook auth & dedupe + analytics/audit logs |
| `tests/reschedule-intent.test.ts` | 5 | Exact `"I might be travelling tomorrow, what are my options?"` reproduction, `"I won't be home tomorrow"`, Hinglish/HI/TA unavailability, no fabricated default slot, blocked confirm on missing date/slot, clear `"Tomorrow morning please"` → target AWB only, stale proposal clearing, language switch |
| `tests/human-takeover.test.ts` | 3 | Takeover isolation per conversation, customer sends during takeover (0 bot replies/TMS writes), Ops reply visible to customer, `Resume Bot` preserving history, `401` unauth, `409` after `STOP`, composer/SSE source assertions |
| `tests/topic-guardrail.test.ts` | 5 | Deterministic off-topic redirects (weather/temp/coding in EN/Hinglish/HI/TA) with 0 Gemini calls & 0 TMS writes, mixed delivery+weather clarification, contextual `"tomorrow"`/`"morning"` in `awaiting_slot`, explicit `"Tomorrow morning please"`, pending action preserved on off-topic turn, `STOP` priority |

**Total: 45 / 45 passed.**

## 300-Conversation Evaluation Harness
```powershell
$env:SAMPLE_CONVERSATIONS_PATH = "<external-path>\sample_conversations.jsonl"
npm run eval:harness
```
Output written to anonymized [eval-results/summary.json](../eval-results/summary.json) (pilot dataset stays outside Git).

- **Mode:** `deterministic_only` (no auto-confirm crutches, no hard-coded sample answers)
- **Overall outcome accuracy:** **100.0% (300 / 300)** · **Rescued (fake TMS):** **183** · **LLM calls / cost:** `0` / `₹0`
- **By language:** `en` 94/94 · `hinglish` 88/88 · `hi` 69/69 · `ta` 49/49
- **By action:** `reattempt` 97/97 · `address_update` 55/55 (11 invalid PINs rejected first) · `prepaid` 31/31 · `rto` 26/26 · `no_reply` 21/21 · `close_politely` 20/20 · `redirect` 18/18 · `no_promise` 17/17 · `opt_out` 15/15

### Real Bugs Caught & Fixed by Tests / Evals
1. Hindi `"माफ़ कीजिए"` ("sorry") falsely matched fee-waiver regex `माफ़` (tightened to `शुल्क माफ़` / `चार्ज माफ़`).
2. Hostile Hindi/Hinglish/Tamil phrases missed `matchesAbuse` or matched phrase opt-out first.
3. Live TMS sandbox test caught `isBareConfirm` rejecting `"Yes, correct"`.
4. Rescheduling fix initially regressed past-tense excuses (`"I was travelling. Deliver tomorrow morning"`, `"Main ghar pe nahi tha, kal dopahar theek hai"`), dropping eval to `284/300`; fixed in `matchesDateUnavailabilityOrQuestion()` and re-verified back at `300/300`.
5. Topic-guardrail tightening initially dropped 8 English `"I was travelling. Deliver tomorrow..."` eval cases (`292/300`); fixed by adding `\bdeliver|re-?deliver|schedule\b` (not `"delivery"`) to `hasPositiveScheduleIntent()`, restoring `300/300`.

> **Caveat:** 100% reflects the structured 300-conversation pilot sample in `deterministic_only` mode. Unseen colloquial messages in production need a working `GEMINI_API_KEY` fallback.

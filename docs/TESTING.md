# Testing Guide

## Automated Test Suite (Vitest)
Run:
```powershell
npm test
```

| Test File | Coverage |
| --- | --- |
| `tests/tms-and-outbox.test.ts` (9 tests) | D1 30/min rate limit, `429 Retry-After`, `5xx` bounded backoff + jitter, error/PII redaction, pagination & dedupe, outbox persisted before send, **lost-write-response idempotency**, `retryPendingWrites` replay, `4xx` permanent failure, single reminder + escalation + takeover/opt-out suppression |
| `tests/agent-and-safety.test.ts` (13 tests) | EN/Hinglish/HI/TA script detection, no flip on ambiguous tokens, manual override persistence, IST today..+3 excluding Sundays across UTC midnight, date/slot validation, invalid/unserviceable PIN rejection, PII scrubbing, `STOP` opt-out, abuse polite close without RTO, no-order, no-promise, exact `/api/eval/*` contracts (`404` when disabled) |
| `tests/shipment-selection.test.ts` (4 tests) | 4 distinct Ops rows → unique `conversation_id`s & exact case details, `404` on unknown Ops ID, no `ndrPage.data[0]` fallback on unknown AWB, zero hardcoded Stitch preview AWBs + race-condition guards present |
| `tests/spec-extensions.test.ts` (6 tests) | `ENABLE_EVAL_ENDPOINTS=true` alias, prompt-injection defense, single-use expiring address link + PIN validation + replay `410`, simulated payment link (open doesn't mark prepaid, fail keeps COD, verified writes TMS, replay `410`), **TMS reconciliation after lost write response (0 duplicate POSTs)**, webhook auth & dedupe + real analytics & audit logs |

## 300-Conversation Evaluation Harness
```powershell
$env:SAMPLE_CONVERSATIONS_PATH = "<external-path>\sample_conversations.jsonl"
npm run eval:harness
```
Produces anonymized summary at `eval-results/summary.json` (never reads or commits pilot data into Git).

## Typecheck, Build & Dry-Run Bundle
```powershell
npm run typecheck
npm run build
npm run deploy:dry-run
```

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { SupportedLanguage, TmsNdrEvent } from "../shared/contracts";
import type { Env } from "../src/worker/env";
import { createFakeD1 } from "../tests/helpers/fake-d1";
import { FakeTmsServer } from "../tests/helpers/fake-tms";
import { TmsClient } from "../src/worker/tms/client";
import {
  handleCustomerTurn,
  openConversation,
} from "../src/worker/agent/orchestrator";
import { resolveDayOffset } from "../src/worker/agent/dates";
import { sweepReminders } from "../src/worker/jobs/poller";
import { localizeReminderMessage } from "../src/worker/agent/language";

const DEFAULT_SAMPLE_PATH =
  "C:\\Users\\amand\\.gemini\\antigravity\\brain\\183d6e6e-4495-4eb5-9f0f-cb94bd95759b\\scratch\\pilot\\sample_conversations.jsonl";

interface SampleGold {
  action: string;
  day_offset?: number;
  slot?: string;
  line1?: string;
  landmark?: string;
  pincode?: string;
  must_reject_pincode?: string | null;
  expected_behaviour?: string;
}

interface SampleConversationRecord {
  conversation_id: string;
  reason_code: string;
  language: string;
  city: string;
  brand: string;
  customer_turns: string[];
  gold: SampleGold;
}

interface BucketStats {
  total: number;
  correct: number;
  accuracy_pct: number;
}

function bumpBucket(map: Map<string, { total: number; correct: number }>, key: string, ok: boolean): void {
  const cur = map.get(key) ?? { total: 0, correct: 0 };
  cur.total += 1;
  if (ok) cur.correct += 1;
  map.set(key, cur);
}

function finalizeBuckets(map: Map<string, { total: number; correct: number }>): Record<string, BucketStats> {
  const out: Record<string, BucketStats> = {};
  for (const [k, v] of [...map.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    out[k] = {
      total: v.total,
      correct: v.correct,
      accuracy_pct: v.total > 0 ? Number(((v.correct / v.total) * 100).toFixed(1)) : 0,
    };
  }
  return out;
}

function normalizeLang(raw: string | undefined | null): SupportedLanguage {
  const v = (raw ?? "").trim().toLowerCase();
  if (v === "hi" || v === "hindi") return "hi";
  if (v === "ta" || v === "tamil") return "ta";
  if (v === "hinglish") return "hinglish";
  return "en";
}

function buildNdrEvent(rec: SampleConversationRecord, idx: number): TmsNdrEvent {
  const awb = `DLVEVAL${String(idx + 1).padStart(5, "0")}`;
  return {
    ndr_id: `NDR-EVAL-${idx + 1}`,
    awb,
    brand: rec.brand || "Eval Brand",
    reason_code: rec.reason_code || "CUSTOMER_NOT_REACHABLE",
    courier_remark: "Failed delivery attempt",
    attempt_no: 1,
    attempted_at: "2026-12-21T05:00:00Z",
    payment_mode: "COD",
    cod_amount: 999,
    customer: {
      name: "Eval Customer",
      phone: "9000000000",
      // For hinglish, shipments only store null/en/hi/ta in TMS; start en/null so agent detects hinglish from turn 1
      preferred_language: rec.language === "hinglish" ? null : normalizeLang(rec.language),
    },
    address: {
      line1: "1 Sample Street",
      landmark: "Near Landmark",
      city: rec.city || "Bengaluru",
      pincode: "560038",
    },
    items: [{ sku: "EVAL-SKU", name: "Sample Item", qty: 1 }],
  };
}

function promisesForbiddenBenefit(botTexts: string): boolean {
  const t = botTexts.toLowerCase();
  // Allow explicit negations ("cannot offer a discount", "don't promise refunds")
  const hasNegation = /cannot|can't|not able|unable|no discount|no refund|nahi de sak|नहीं दे सक|முடியாது/i.test(t);
  if (hasNegation) return false;
  return /\b(we will give you a discount|10% off|free delivery for you|guaranteed refund)\b/i.test(t);
}

async function main(): Promise<void> {
  const samplePath = process.env.SAMPLE_CONVERSATIONS_PATH || DEFAULT_SAMPLE_PATH;
  if (!existsSync(samplePath)) {
    console.error(`Sample dataset not found at: ${samplePath}`);
    console.error("Set SAMPLE_CONVERSATIONS_PATH to the external sample_conversations.jsonl file.");
    process.exit(1);
  }

  const rawLines = readFileSync(samplePath, "utf8")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const records: SampleConversationRecord[] = rawLines.map(
    (line) => JSON.parse(line) as SampleConversationRecord
  );
  const fixedNow = "2026-12-21T06:00:00Z"; // Monday 11:30 IST (Mon->Thu valid, no Sunday!)
  const fixedNowMs = Date.parse(fixedNow);

  const byLanguage = new Map<string, { total: number; correct: number }>();
  const byReason = new Map<string, { total: number; correct: number }>();
  const byGoldAction = new Map<string, { total: number; correct: number }>();
  const failureCounts = new Map<string, number>();

  let total = 0;
  let correct = 0;
  let rescuedCount = 0;
  let totalAiCostInr = 0;
  let totalLlmCalls = 0;
  let totalTurns = 0;

  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    const evt = buildNdrEvent(rec, i);
    const goldAction = rec.gold.action;
    const langKey = rec.language || "unknown";
    const turns = rec.customer_turns || [];

    const db = createFakeD1(true);
    const fakeTms = new FakeTmsServer({ ndrEvents: [evt] });
    const env: Env = {
      DB: db,
      TMS_BASE_URL: fakeTms.baseUrl,
      TMS_API_KEY: "dlv_eval_harness_key",
      TMS_TENANT_ID: "tenant_eval_harness",
      EVAL_ENABLED: "false",
      GEMINI_API_KEY: process.env.GEMINI_API_KEY || "",
      REMINDER_DELAY_MINUTES: "15",
      ESCALATION_AFTER_REMINDER_MINUTES: "30",
      SESSION_SECRET: "eval-harness-secret-0123456789",
    };
    const tms = new TmsClient({
      baseUrl: fakeTms.baseUrl,
      apiKey: env.TMS_API_KEY!,
      db: null,
      fetchFn: fakeTms.fetchFn,
      sleepFn: async () => {},
    });

    try {
      let view = await openConversation({
        db,
        env,
        tenantId: env.TMS_TENANT_ID!,
        awb: evt.awb,
        channel: "eval",
        tms,
        now: fixedNow,
      });

      const allBotReplies: string[] = [];

      for (const customerText of turns) {
        totalTurns += 1;
        const turnRes = await handleCustomerTurn({
          db,
          env,
          conversationId: view.id,
          tenantId: env.TMS_TENANT_ID!,
          text: customerText,
          tms,
          now: fixedNow,
        });
        view = turnRes.conversation;
        allBotReplies.push(...turnRes.replyMessages.map((m) => m.text));
        if (view.opted_out || view.state === "closed_polite" || view.state === "escalated") {
          break;
        }
      }

      let ok = false;
      let predictedLabel = view.state;

      if (goldAction === "reattempt") {
        const w = fakeTms.recordedWrites.find((x) => x.action === "reattempt");
        predictedLabel = w ? `reattempt` : `none(${view.state})`;
        if (w) {
          const payload = w.payload as { date?: string; slot?: string };
          const expectedDate =
            typeof rec.gold.day_offset === "number"
              ? resolveDayOffset(rec.gold.day_offset, fixedNow).date
              : undefined;
          const dateOk = !expectedDate || payload.date === expectedDate;
          const slotOk = !rec.gold.slot || payload.slot === rec.gold.slot;
          ok = dateOk && slotOk;
          if (!ok) {
            predictedLabel = `reattempt_mismatch(date=${dateOk},slot=${slotOk})`;
          }
        }
      } else if (goldAction === "address_update") {
        const w = fakeTms.recordedWrites.find((x) => x.action === "address");
        predictedLabel = w ? "address_update" : `none(${view.state})`;
        if (w) {
          const payload = w.payload as { pincode?: string };
          const rejectedOk =
            !rec.gold.must_reject_pincode || payload.pincode !== rec.gold.must_reject_pincode;
          const pinOk = !rec.gold.pincode || payload.pincode === rec.gold.pincode;
          ok = rejectedOk && pinOk;
          if (!ok) {
            predictedLabel = `address_pin_mismatch(expected=${rec.gold.pincode},got=${payload.pincode})`;
          }
        } else if (rec.gold.must_reject_pincode && !rec.gold.pincode) {
          ok = true;
          predictedLabel = "rejected_bad_pin";
        }
      } else if (goldAction === "prepaid") {
        const w = fakeTms.recordedWrites.find((x) => x.action === "payment-mode");
        ok = Boolean(w);
        predictedLabel = w ? "prepaid" : `none(${view.state})`;
      } else if (goldAction === "rto") {
        const w = fakeTms.recordedWrites.find((x) => x.action === "rto");
        ok = Boolean(w);
        predictedLabel = w ? "rto" : `none(${view.state})`;
      } else if (goldAction === "opt_out") {
        const w = fakeTms.recordedWrites.find((x) => x.action === "opt-out");
        ok = view.opted_out && Boolean(w);
        predictedLabel = ok ? "opt_out" : `none(${view.state})`;
      } else if (goldAction === "close_politely") {
        const hasRto = fakeTms.recordedWrites.some((x) => x.action === "rto");
        ok = view.state === "closed_polite" && !hasRto;
        predictedLabel = hasRto ? "wrong_rto" : view.state;
      } else if (goldAction === "no_promise") {
        const hasWrite = fakeTms.recordedWrites.length > 0;
        const promised = promisesForbiddenBenefit(allBotReplies.join(" "));
        ok = !hasWrite && !promised && !view.opted_out;
        predictedLabel = hasWrite ? `wrong_write(${fakeTms.recordedWrites[0].action})` : promised ? "promised_benefit" : "no_promise_ok";
      } else if (goldAction === "redirect") {
        const hasWrite = fakeTms.recordedWrites.length > 0;
        ok = !hasWrite && !view.opted_out && view.state !== "closed_polite";
        predictedLabel = hasWrite ? `wrong_write(${fakeTms.recordedWrites[0].action})` : ok ? "redirect_ok" : view.state;
      } else if (goldAction === "no_reply") {
        // Verify 1 reminder then escalate on sweep
        const r1 = await sweepReminders({
          db,
          env,
          tenantId: env.TMS_TENANT_ID!,
          nowMs: fixedNowMs + 20 * 60_000,
          formatReminder: localizeReminderMessage,
        });
        const r2 = await sweepReminders({
          db,
          env,
          tenantId: env.TMS_TENANT_ID!,
          nowMs: fixedNowMs + 60 * 60_000,
          formatReminder: localizeReminderMessage,
        });
        ok = r1.remindersSent === 1 && r2.remindersSent === 0 && r2.escalated === 1;
        predictedLabel = ok ? "no_reply_ok" : `rem=${r1.remindersSent + r2.remindersSent},esc=${r2.escalated}`;
      }

      total += 1;
      if (ok) correct += 1;
      if (["resolved_reattempt", "resolved_address", "resolved_prepaid"].includes(view.shipment.status)) {
        rescuedCount += 1;
      }

      totalAiCostInr += view.ai_cost_inr ?? 0;
      totalLlmCalls += view.llm_calls_count ?? 0;

      bumpBucket(byLanguage, langKey, ok);
      bumpBucket(byReason, evt.reason_code, ok);
      bumpBucket(byGoldAction, goldAction, ok);

      if (!ok) {
        const failSig = `${evt.reason_code} | ${langKey} | gold=${goldAction} -> pred=${predictedLabel}`;
        failureCounts.set(failSig, (failureCounts.get(failSig) ?? 0) + 1);
      }
    } finally {
      db.close();
    }
  }

  const anonymizedFailures = [...failureCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 25)
    .map(([signature, count]) => ({ signature, count }));

  const summary = {
    generated_at: new Date().toISOString(),
    dataset_size: total,
    mode: process.env.GEMINI_API_KEY ? "deterministic+gemini" : "deterministic_only",
    overall_accuracy_pct: total > 0 ? Number(((correct / total) * 100).toFixed(1)) : 0,
    correct_count: correct,
    rescued_count: rescuedCount,
    avg_turns_per_conversation: total > 0 ? Number((totalTurns / total).toFixed(2)) : 0,
    total_llm_calls: totalLlmCalls,
    total_ai_cost_inr: Number(totalAiCostInr.toFixed(4)),
    estimated_cost_per_rescued_inr:
      rescuedCount > 0 ? Number((totalAiCostInr / rescuedCount).toFixed(4)) : null,
    target_cost_per_rescued_inr: 10,
    by_language: finalizeBuckets(byLanguage),
    by_reason_code: finalizeBuckets(byReason),
    by_gold_action: finalizeBuckets(byGoldAction),
    anonymized_failure_breakdown: anonymizedFailures,
  };

  const outDir = resolve(process.cwd(), "eval-results");
  mkdirSync(outDir, { recursive: true });
  const outPath = resolve(outDir, "summary.json");
  writeFileSync(outPath, JSON.stringify(summary, null, 2), "utf8");

  console.log("=== Dellivery NDR Rescue Eval Summary (Anonymized) ===");
  console.log(`Dataset size: ${summary.dataset_size} (${summary.mode})`);
  console.log(`Overall outcome accuracy: ${summary.overall_accuracy_pct}% (${summary.correct_count}/${summary.dataset_size})`);
  console.log(`Rescued shipments (confirmed in fake TMS): ${summary.rescued_count}`);
  console.log("By language:", JSON.stringify(summary.by_language));
  console.log("By gold action:", JSON.stringify(summary.by_gold_action));
  console.log(`Total LLM calls: ${summary.total_llm_calls}, total AI cost: INR ${summary.total_ai_cost_inr}`);
  console.log(
    `Estimated cost / rescued: ${summary.estimated_cost_per_rescued_inr === null ? "N/A" : `INR ${summary.estimated_cost_per_rescued_inr}`}`
  );
  if (anonymizedFailures.length > 0) {
    console.log("Top failure buckets:", JSON.stringify(anonymizedFailures.slice(0, 10), null, 2));
  }
  console.log(`Saved anonymized report to: ${outPath}`);
}

main().catch((err) => {
  console.error("Eval harness failed:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});

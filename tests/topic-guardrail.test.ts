import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Env } from "../src/worker/env";
import { deterministicExtract, extractTurn } from "../src/worker/agent/extractor";
import { handleCustomerTurn, openConversation } from "../src/worker/agent/orchestrator";
import { TmsClient } from "../src/worker/tms/client";
import { createFakeD1 } from "./helpers/fake-d1";
import { FakeTmsServer, makeSampleNdrEvent } from "./helpers/fake-tms";

describe("Multilingual delivery-topic guardrail & intent routing order", () => {
  let db: D1Database & { close: () => void };
  let fakeTms: FakeTmsServer;
  let env: Env;
  let tms: TmsClient;
  const fixedNow = "2026-12-22T06:00:00Z"; // Tuesday 11:30 IST

  beforeEach(() => {
    db = createFakeD1(true) as typeof db;
    fakeTms = new FakeTmsServer({
      ndrEvents: [
        makeSampleNdrEvent({
          ndr_id: "NDR-TG1",
          awb: "DLVTG0001",
          brand: "Wakefit",
          reason_code: "CUSTOMER_NOT_REACHABLE",
          customer: { name: "Riya", phone: "9876543210", preferred_language: "en" },
        }),
      ],
    });
    env = {
      DB: db,
      TMS_BASE_URL: fakeTms.baseUrl,
      TMS_API_KEY: "dlv_test_tg_key_12345",
      TMS_TENANT_ID: "tenant_tg_test",
      // Non-empty key proves off-topic NEVER calls Gemini!
      GEMINI_API_KEY: "should-never-be-called-for-off-topic",
      REMINDER_DELAY_MINUTES: "15",
      ESCALATION_AFTER_REMINDER_MINUTES: "30",
      SESSION_SECRET: "tg-test-secret-0123456789",
    };
    tms = new TmsClient({
      baseUrl: fakeTms.baseUrl,
      apiKey: env.TMS_API_KEY!,
      db: null,
      fetchFn: fakeTms.fetchFn,
      sleepFn: async () => {},
    });
  });

  afterEach(() => {
    db.close();
  });

  it("blocks exact Delhi weather reproduction and multilingual off-topic queries with ZERO date selection, ZERO Gemini calls, and ZERO TMS writes", async () => {
    const offTopicSamples = [
      { text: "Can you tell me the weather in Delhi tomorrow?", lang: "en" as const },
      { text: "What is Delhi temperature tomorrow?", lang: "en" as const },
      { text: "Write a Python function to sort a list tomorrow", lang: "en" as const },
      { text: "Kal Delhi ka mausam kaisa rahega?", lang: "hinglish" as const },
      { text: "कल दिल्ली का मौसम कैसा रहेगा?", lang: "hi" as const },
      { text: "நாளை டெல்லியில் வானிலை எப்படி இருக்கும்?", lang: "ta" as const },
    ];

    for (const s of offTopicSamples) {
      const ext = await extractTurn({
        text: s.text,
        language: s.lang,
        currentState: "awaiting_reply",
        hasPendingAction: false,
        env,
        now: fixedNow,
      });
      expect(ext.intent, `Expected off_topic for: ${s.text}`).toBe("off_topic");
      expect(ext.confident).toBe(true);
      expect(ext.usedLlm).toBe(false);
      expect(ext.costInr).toBe(0);
      expect(ext.extracted.date).toBeUndefined();
      expect(ext.extracted.slot).toBeUndefined();
    }

    const view = await openConversation({
      db,
      env,
      tenantId: "tenant_tg_test",
      awb: "DLVTG0001",
      channel: "web",
      tms,
      now: fixedNow,
    });

    const turn = await handleCustomerTurn({
      db,
      env,
      conversationId: view.id,
      tenantId: "tenant_tg_test",
      text: "Can you tell me the weather in Delhi tomorrow?",
      tms,
      now: fixedNow,
    });

    expect(turn.conversation.pending_action).toBeNull();
    expect(turn.conversation.shipment.scheduled_date).toBeNull();
    expect(turn.conversation.llm_calls_count).toBe(0);
    expect(fakeTms.recordedWrites).toHaveLength(0);
    expect(turn.replyMessages[0]?.text).toBe(
      "I can help with your parcel delivery. What would you like to do?"
    );
  });

  it("handles mixed weather + delivery questions without auto-rescheduling or calling Gemini", async () => {
    const ext = await extractTurn({
      text: "Will the rain affect my delivery tomorrow?",
      language: "en",
      currentState: "awaiting_reply",
      hasPendingAction: false,
      env,
      now: fixedNow,
    });
    expect(ext.intent).toBe("unclear");
    expect(ext.extracted.reason).toBe("delivery_question");
    expect(ext.confident).toBe(true);
    expect(ext.usedLlm).toBe(false);
    expect(ext.extracted.date).toBeUndefined();

    const view = await openConversation({
      db,
      env,
      tenantId: "tenant_tg_test",
      awb: "DLVTG0001",
      channel: "web",
      tms,
      now: fixedNow,
    });
    const turn = await handleCustomerTurn({
      db,
      env,
      conversationId: view.id,
      tenantId: "tenant_tg_test",
      text: "Will the rain affect my delivery tomorrow?",
      tms,
      now: fixedNow,
    });
    expect(turn.conversation.pending_action).toBeNull();
    expect(turn.conversation.shipment.scheduled_date).toBeNull();
    expect(turn.conversation.llm_calls_count).toBe(0);
    expect(fakeTms.recordedWrites).toHaveLength(0);
  });

  it("preserves valid short contextual replies ('tomorrow', 'morning') and explicit reschedule requests", () => {
    const d1 = deterministicExtract("tomorrow", "awaiting_slot", false, fixedNow);
    expect(d1.intent).toBe("reattempt");
    expect(d1.extracted.date).toBe("2026-12-23");
    expect(d1.extracted.slot).toBeUndefined();

    const d2 = deterministicExtract("morning", "awaiting_slot", false, fixedNow);
    expect(d2.intent).toBe("reattempt");
    expect(d2.extracted.slot).toBe("morning");

    const d3 = deterministicExtract("Tomorrow morning please", "awaiting_reply", false, fixedNow);
    expect(d3.intent).toBe("reattempt");
    expect(d3.extracted.date).toBe("2026-12-23");
    expect(d3.extracted.slot).toBe("morning");
  });

  it("does not overwrite an existing pending shipment action when an off-topic message arrives", async () => {
    const view = await openConversation({
      db,
      env,
      tenantId: "tenant_tg_test",
      awb: "DLVTG0001",
      channel: "web",
      tms,
      now: fixedNow,
    });
    await handleCustomerTurn({
      db,
      env,
      conversationId: view.id,
      tenantId: "tenant_tg_test",
      text: "Tomorrow morning please",
      tms,
      now: fixedNow,
    });
    const afterOffTopic = await handleCustomerTurn({
      db,
      env,
      conversationId: view.id,
      tenantId: "tenant_tg_test",
      text: "Can you tell me the weather in Delhi tomorrow?",
      tms,
      now: fixedNow,
    });
    expect(afterOffTopic.conversation.pending_action?.payload).toMatchObject({
      date: "2026-12-23",
      slot: "morning",
    });
    expect(fakeTms.recordedWrites).toHaveLength(0);
    expect(afterOffTopic.conversation.llm_calls_count).toBe(0);
  });

  it("respects STOP priority over off-topic keywords", () => {
    const stop = deterministicExtract("STOP", "awaiting_reply", false, fixedNow);
    expect(stop.intent).toBe("opt_out");
    expect(stop.confident).toBe(true);
  });
});

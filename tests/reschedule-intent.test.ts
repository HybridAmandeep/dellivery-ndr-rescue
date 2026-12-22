import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Env } from "../src/worker/env";
import { deterministicExtract, extractTurn } from "../src/worker/agent/extractor";
import {
  handleConfirmAction,
  handleCustomerTurn,
  handleLanguageChange,
  openConversation,
} from "../src/worker/agent/orchestrator";
import { TmsClient } from "../src/worker/tms/client";
import { createFakeD1 } from "./helpers/fake-d1";
import { FakeTmsServer, makeSampleNdrEvent } from "./helpers/fake-tms";

describe("Rescheduling intent, unavailability negation, and confirmation safety", () => {
  let db: D1Database & { close: () => void };
  let fakeTms: FakeTmsServer;
  let env: Env;
  let tms: TmsClient;
  const fixedNow = "2026-12-22T06:00:00Z"; // Tuesday 11:30 IST (tomorrow = 2026-12-23 Wed)

  beforeEach(() => {
    db = createFakeD1(true) as typeof db;
    fakeTms = new FakeTmsServer({
      ndrEvents: [
        makeSampleNdrEvent({
          ndr_id: "NDR-R1",
          awb: "DLVRESCH001",
          brand: "Wakefit",
          reason_code: "CUSTOMER_NOT_REACHABLE",
          customer: { name: "Riya Verma", phone: "9876543210", preferred_language: "en" },
        }),
        makeSampleNdrEvent({
          ndr_id: "NDR-R2",
          awb: "DLVRESCH002",
          brand: "boAt",
          reason_code: "CUSTOMER_NOT_REACHABLE",
          customer: { name: "Anil Kumar", phone: "9123456789", preferred_language: "en" },
        }),
      ],
    });
    env = {
      DB: db,
      TMS_BASE_URL: fakeTms.baseUrl,
      TMS_API_KEY: "dlv_test_resch_key_12345",
      TMS_TENANT_ID: "tenant_resch_test",
      GEMINI_API_KEY: "",
      REMINDER_DELAY_MINUTES: "15",
      ESCALATION_AFTER_REMINDER_MINUTES: "30",
      SESSION_SECRET: "resch-test-secret-0123456789",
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

  it("reproduction: 'I might be travelling tomorrow, what are my options?' never selects tomorrow or enables confirm", async () => {
    const det = deterministicExtract(
      "I might be travelling tomorrow, what are my options?",
      "awaiting_reply",
      false,
      fixedNow
    );
    expect(det.confident).toBe(false);
    expect(det.extracted.date).toBeUndefined();
    expect(det.extracted.reason).toBe("unavailable_or_options");

    const view = await openConversation({
      db,
      env,
      tenantId: "tenant_resch_test",
      awb: "DLVRESCH001",
      channel: "web",
      tms,
      now: fixedNow,
    });

    const turn = await handleCustomerTurn({
      db,
      env,
      conversationId: view.id,
      tenantId: "tenant_resch_test",
      text: "I might be travelling tomorrow, what are my options?",
      tms,
      now: fixedNow,
    });

    expect(turn.conversation.state).toBe("awaiting_slot");
    expect(turn.conversation.pending_action).toBeNull();
    expect(turn.conversation.shipment.scheduled_date).toBeNull();
    expect(turn.conversation.shipment.scheduled_slot).toBeNull();
    expect(fakeTms.recordedWrites).toHaveLength(0);

    const botText = turn.replyMessages.map((m) => m.text).join(" ").toLowerCase();
    expect(botText).toContain("alternative");
    expect(botText).not.toMatch(/please confirm: re-attempt|confirmed|has been scheduled/i);

    // Attempting confirm anyway must NOT write to TMS
    await handleConfirmAction({
      db,
      env,
      conversationId: view.id,
      tenantId: "tenant_resch_test",
      decision: "confirm",
      tms,
      now: fixedNow,
    });
    expect(fakeTms.recordedWrites).toHaveLength(0);
  });

  it("handles 'I won't be home tomorrow' plus Hinglish, Hindi, and Tamil unavailability without selecting tomorrow", async () => {
    const cases = [
      { text: "I won't be home tomorrow", lang: "en" },
      { text: "Kal main ghar pe nahi rahunga, options kya hai?", lang: "hinglish" },
      { text: "कल मैं घर पर नहीं रहूँगा, क्या विकल्प हैं?", lang: "hi" },
      { text: "நாளை நான் வீட்டில் இருக்க மாட்டேன், என்ன விருப்பங்கள் உள்ளன?", lang: "ta" },
    ];

    for (const c of cases) {
      const det = deterministicExtract(c.text, "awaiting_reply", false, fixedNow);
      expect(det.confident, `Expected ambiguous for ${c.lang}: ${c.text}`).toBe(false);
      expect(det.extracted.date, `Should NOT select date for ${c.lang}: ${c.text}`).toBeUndefined();
      expect(det.extracted.reason).toBe("unavailable_or_options");
    }

    const view = await openConversation({
      db,
      env,
      tenantId: "tenant_resch_test",
      awb: "DLVRESCH001",
      channel: "web",
      tms,
      now: fixedNow,
    });
    const t = await handleCustomerTurn({
      db,
      env,
      conversationId: view.id,
      tenantId: "tenant_resch_test",
      text: "I won't be home tomorrow",
      tms,
      now: fixedNow,
    });
    expect(t.conversation.pending_action).toBeNull();
    expect(t.conversation.state).toBe("awaiting_slot");
    expect(fakeTms.recordedWrites).toHaveLength(0);
  });

  it("never fabricates a default slot when only date or only slot is provided, and blocks confirm server-side", async () => {
    const view = await openConversation({
      db,
      env,
      tenantId: "tenant_resch_test",
      awb: "DLVRESCH001",
      channel: "web",
      tms,
      now: fixedNow,
    });

    // Date only -> NO fabricated "morning" slot!
    const dateOnly = await handleCustomerTurn({
      db,
      env,
      conversationId: view.id,
      tenantId: "tenant_resch_test",
      text: "Tomorrow please",
      tms,
      now: fixedNow,
    });
    expect(dateOnly.conversation.state).toBe("awaiting_slot");
    expect((dateOnly.conversation.pending_action?.payload as { slot?: string } | undefined)?.slot).toBe("");

    // Trying to confirm by text OR API while slot is missing must NEVER write to TMS
    await handleCustomerTurn({
      db,
      env,
      conversationId: view.id,
      tenantId: "tenant_resch_test",
      text: "Yes, confirm",
      tms,
      now: fixedNow,
    });
    expect(fakeTms.recordedWrites).toHaveLength(0);

    await handleConfirmAction({
      db,
      env,
      conversationId: view.id,
      tenantId: "tenant_resch_test",
      decision: "confirm",
      tms,
      now: fixedNow,
    });
    expect(fakeTms.recordedWrites).toHaveLength(0);

    // Slot only on a second shipment -> still blocked from confirm
    const view2 = await openConversation({
      db,
      env,
      tenantId: "tenant_resch_test",
      awb: "DLVRESCH002",
      channel: "web",
      tms,
      now: fixedNow,
    });
    const slotOnly = await handleCustomerTurn({
      db,
      env,
      conversationId: view2.id,
      tenantId: "tenant_resch_test",
      text: "Morning slot",
      tms,
      now: fixedNow,
    });
    expect(slotOnly.conversation.state).toBe("awaiting_slot");
    await handleConfirmAction({
      db,
      env,
      conversationId: view2.id,
      tenantId: "tenant_resch_test",
      decision: "confirm",
      tms,
      now: fixedNow,
    });
    expect(fakeTms.recordedWrites).toHaveLength(0);
  });

  it("handles clear 'Tomorrow morning please' -> confirm -> writes ONLY to the targeted AWB", async () => {
    const v1 = await openConversation({
      db,
      env,
      tenantId: "tenant_resch_test",
      awb: "DLVRESCH001",
      channel: "web",
      tms,
      now: fixedNow,
    });
    await openConversation({
      db,
      env,
      tenantId: "tenant_resch_test",
      awb: "DLVRESCH002",
      channel: "web",
      tms,
      now: fixedNow,
    });

    const t1 = await handleCustomerTurn({
      db,
      env,
      conversationId: v1.id,
      tenantId: "tenant_resch_test",
      text: "Tomorrow morning please",
      tms,
      now: fixedNow,
    });
    expect(t1.conversation.state).toBe("awaiting_confirmation");
    expect(t1.conversation.pending_action?.payload).toMatchObject({
      date: "2026-12-23",
      slot: "morning",
    });
    expect(fakeTms.recordedWrites).toHaveLength(0);
    // Shipment record must NOT claim scheduled before confirmation + write-back
    expect(t1.conversation.shipment.scheduled_date).toBeNull();
    expect(t1.conversation.shipment.status).not.toBe("resolved_reattempt");

    const t2 = await handleCustomerTurn({
      db,
      env,
      conversationId: v1.id,
      tenantId: "tenant_resch_test",
      text: "Yes, correct",
      tms,
      now: fixedNow,
    });
    expect(fakeTms.recordedWrites).toHaveLength(1);
    expect(fakeTms.recordedWrites[0].awb).toBe("DLVRESCH001");
    expect(fakeTms.recordedWrites[0].action).toBe("reattempt");
    expect(fakeTms.recordedWrites[0].payload).toMatchObject({
      date: "2026-12-23",
      slot: "morning",
    });
    expect(t2.conversation.shipment.status).toBe("resolved_reattempt");
    expect(t2.conversation.shipment.scheduled_date).toBe("2026-12-23");
    expect(t2.conversation.shipment.scheduled_slot).toBe("morning");
  });

  it("clears stale pending proposal when customer later says they are unavailable and preserves state across language switch", async () => {
    const v1 = await openConversation({
      db,
      env,
      tenantId: "tenant_resch_test",
      awb: "DLVRESCH001",
      channel: "web",
      tms,
      now: fixedNow,
    });
    await handleCustomerTurn({
      db,
      env,
      conversationId: v1.id,
      tenantId: "tenant_resch_test",
      text: "Tomorrow morning please",
      tms,
      now: fixedNow,
    });
    const back = await handleCustomerTurn({
      db,
      env,
      conversationId: v1.id,
      tenantId: "tenant_resch_test",
      text: "Actually I might be travelling tomorrow, what are my options?",
      tms,
      now: fixedNow,
    });
    expect(back.conversation.state).toBe("awaiting_slot");
    expect(back.conversation.pending_action).toBeNull();
    expect(fakeTms.recordedWrites).toHaveLength(0);

    // Switch language to Hindi -> keeps AWB & null pending_action intact, zero TMS writes
    const switched = await handleLanguageChange({
      db,
      env,
      conversationId: v1.id,
      tenantId: "tenant_resch_test",
      preference: "hi",
      now: fixedNow,
    });
    expect(switched.effective_language).toBe("hi");
    expect(switched.shipment.awb).toBe("DLVRESCH001");
    expect(switched.pending_action).toBeNull();
    expect(switched.state).toBe("awaiting_slot");
    expect(fakeTms.recordedWrites).toHaveLength(0);

    // Sanity check extractTurn without key stays safe & never claims Gemini was used
    const ext = await extractTurn({
      text: "I might be travelling tomorrow, what are my options?",
      language: "en",
      currentState: "awaiting_reply",
      hasPendingAction: false,
      env: { GEMINI_API_KEY: "" },
      now: fixedNow,
    });
    expect(ext.usedLlm).toBe(false);
    expect(ext.extracted.date).toBeUndefined();
  });
});

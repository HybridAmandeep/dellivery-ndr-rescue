import { readFileSync } from "node:fs";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { Env } from "../src/worker/env";
import { createFakeD1 } from "./helpers/fake-d1";
import { FakeTmsServer, makeSampleNdrEvent } from "./helpers/fake-tms";
import {
  getAvailableDates,
  isSundayIst,
  resolveDayOffset,
  toIstDateString,
  validateReattemptDate,
} from "../src/worker/agent/dates";
import {
  detectLanguageFromText,
  resolveEffectiveLanguage,
} from "../src/worker/agent/language";
import { scrubForLlm } from "../src/worker/agent/pii";
import {
  handleConfirmAction,
  handleCustomerTurn,
  handleLanguageChange,
  openConversation,
} from "../src/worker/agent/orchestrator";
import { TmsClient } from "../src/worker/tms/client";
import { createApp } from "../src/worker/index";
import { upsertTenant } from "../src/worker/db/repo";
import { runScheduledTick } from "../src/worker/jobs/poller";

function makeEnv(db: D1Database, overrides: Partial<Env> = {}): Env {
  return {
    DB: db,
    TMS_BASE_URL: "https://tms.test",
    TMS_API_KEY: "dlv_test_agent_key_123456",
    TMS_TENANT_ID: "tenant_agent_test",
    EVAL_ENABLED: "false",
    REMINDER_DELAY_MINUTES: "15",
    ESCALATION_AFTER_REMINDER_MINUTES: "30",
    SESSION_SECRET: "test-session-secret-abcdef0123456789",
    // GEMINI_API_KEY intentionally unset to test deterministic guardrails offline
    ...overrides,
  };
}

describe("Language detection, IST dates, and PII scrubbing", () => {
  it("detects EN, Hinglish, Hindi (Devanagari), and Tamil scripts accurately", () => {
    expect(detectLanguageFromText("Please deliver tomorrow morning at my home", "en")).toMatchObject({
      language: "en",
      confident: true,
      script: "latin",
    });
    expect(detectLanguageFromText("kal subah ghar par bhej dena bhai", "en")).toMatchObject({
      language: "hinglish",
      confident: true,
      script: "latin",
    });
    expect(detectLanguageFromText("कृपया कल सुबह डिलीवरी कर दीजिए", "en")).toMatchObject({
      language: "hi",
      confident: true,
      script: "devanagari",
    });
    expect(detectLanguageFromText("நாளை காலை டெலிவரி செய்யுங்கள்", "en")).toMatchObject({
      language: "ta",
      confident: true,
      script: "tamil",
    });
  });

  it("does NOT flip language on bare yes/no/ok/haan/sari/AWB/PIN/numbers/emojis", () => {
    const ambiguousInputs = [
      "yes",
      "no",
      "ok",
      "haan",
      "sari",
      "1",
      "2",
      "DLV123456789",
      "560038",
      "2026-12-23",
      "👍🙏",
      "...",
      "ஆம்",
      "हाँ",
    ];
    for (const input of ambiguousInputs) {
      const res = detectLanguageFromText(input, "ta");
      expect(res.confident, `expected not confident for "${input}"`).toBe(false);
      expect(res.language, `expected fallback kept for "${input}"`).toBe("ta");
    }
  });

  it("respects manual language override over auto-detected language", () => {
    expect(resolveEffectiveLanguage("ta", "en")).toBe("ta");
    expect(resolveEffectiveLanguage("hi", "hinglish")).toBe("hi");
    expect(resolveEffectiveLanguage("auto", "hinglish")).toBe("hinglish");
  });

  it("computes IST today..+3 excluding Sundays across UTC midnight boundary", () => {
    // 2026-12-26 19:00 UTC === 2026-12-27 00:30 IST (Sunday!)
    const utcSatEvening = "2026-12-26T19:00:00Z";
    expect(toIstDateString(utcSatEvening)).toBe("2026-12-27");
    expect(isSundayIst("2026-12-27")).toBe(true);

    const options = getAvailableDates("en", utcSatEvening);
    expect(options.length).toBeGreaterThanOrEqual(2);
    for (const opt of options) {
      expect(isSundayIst(opt.date)).toBe(false);
      expect(opt.day_offset).toBeGreaterThanOrEqual(0);
      expect(opt.day_offset).toBeLessThanOrEqual(3);
    }

    // Offset 0 on Sunday shifts forward to Monday
    const shifted = resolveDayOffset(0, utcSatEvening);
    expect(shifted.shiftedFromSunday).toBe(true);
    expect(shifted.date).toBe("2026-12-28");

    // Validation rejects Sunday, past, > +3 days, invalid format
    expect(validateReattemptDate("2026-12-27", utcSatEvening)).toMatchObject({
      valid: false,
      reason: "sunday",
    });
    expect(validateReattemptDate("2026-12-26", utcSatEvening)).toMatchObject({
      valid: false,
      reason: "past",
    });
    expect(validateReattemptDate("2026-12-31", utcSatEvening)).toMatchObject({
      valid: false,
      reason: "too_far",
    });
    expect(validateReattemptDate("23-12-2026", utcSatEvening)).toMatchObject({
      valid: false,
      reason: "format",
    });
    expect(validateReattemptDate("2026-12-28", utcSatEvening)).toMatchObject({
      valid: true,
      date: "2026-12-28",
    });
  });

  it("scrubs phones, emails, UPI, cards, API keys, names, and street/house lines before LLM", () => {
    const raw =
      "Call Priya Sharma at +91 9876543210 or email priya@example.com, pay priya@okaxis card 4111 2222 3333 4444. " +
      "Flat 12B, 42 MG Road near Metro. Key dlv_secret_key_abc12345 AIzaSyDummyKey123456";
    const scrubbed = scrubForLlm(raw, {
      customer_name: "Priya Sharma",
      customer_phone: "9876543210",
      address_line1: "42 MG Road",
      address_landmark: "Near Metro",
    });

    expect(scrubbed).not.toContain("9876543210");
    expect(scrubbed).not.toContain("priya@example.com");
    expect(scrubbed).not.toContain("priya@okaxis");
    expect(scrubbed).not.toContain("4111 2222 3333 4444");
    expect(scrubbed).not.toContain("dlv_secret_key_abc12345");
    expect(scrubbed).not.toContain("AIzaSyDummyKey123456");
    expect(scrubbed).not.toContain("Priya");
    expect(scrubbed).not.toContain("Sharma");
    expect(scrubbed).not.toContain("42 MG Road");
    expect(scrubbed).toContain("[REDACTED_PHONE]");
    expect(scrubbed).toContain("[REDACTED_EMAIL]");
    expect(scrubbed).toContain("[UPI]");
    expect(scrubbed).toContain("[REDACTED_KEY]");
  });
});

describe("Orchestrator flows, safety guardrails, and exact eval endpoints", () => {
  let db: D1Database & { close: () => void; sqlite: { prepare: (s: string) => { all: (...a: unknown[]) => unknown[] } } };
  let fakeTms: FakeTmsServer;
  let env: Env;
  let tms: TmsClient;
  const fixedNow = "2026-12-21T06:00:00Z"; // Monday 11:30 IST

  beforeEach(() => {
    db = createFakeD1(true) as typeof db;
    fakeTms = new FakeTmsServer({
      ndrEvents: [
        makeSampleNdrEvent({
          ndr_id: "NDR-A1",
          awb: "DLVAGENT001",
          reason_code: "CUSTOMER_NOT_REACHABLE",
          customer: { name: "Arjun Rao", phone: "9876501234", preferred_language: "en" },
        }),
        makeSampleNdrEvent({
          ndr_id: "NDR-A2",
          awb: "DLVAGENT002",
          reason_code: "ADDRESS_ISSUE",
          customer: { name: "Meena Iyer", phone: "9876505678", preferred_language: "en" },
        }),
      ],
    });
    env = makeEnv(db);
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

  it("persists manual language override even when customer sends ambiguous or other-script text", async () => {
    const view = await openConversation({
      db,
      env,
      tenantId: "tenant_agent_test",
      awb: "DLVAGENT001",
      channel: "web",
      tms,
      now: fixedNow,
    });

    const switched = await handleLanguageChange({
      db,
      env,
      conversationId: view.id,
      tenantId: "tenant_agent_test",
      preference: "ta",
      now: fixedNow,
    });
    expect(switched.manual_language).toBe("ta");
    expect(switched.effective_language).toBe("ta");

    const turn = await handleCustomerTurn({
      db,
      env,
      conversationId: view.id,
      tenantId: "tenant_agent_test",
      text: "ok",
      tms,
      now: fixedNow,
    });
    expect(turn.conversation.manual_language).toBe("ta");
    expect(turn.conversation.effective_language).toBe("ta");
    expect(turn.conversation.shipment.awb).toBe("DLVAGENT001");
  });

  it("requires explicit confirmation before writing reattempt and validates slot/date", async () => {
    const view = await openConversation({
      db,
      env,
      tenantId: "tenant_agent_test",
      awb: "DLVAGENT001",
      channel: "web",
      tms,
      now: fixedNow,
    });

    // Turn 1 proposes reattempt for tomorrow morning -> NO TMS write yet!
    const t1 = await handleCustomerTurn({
      db,
      env,
      conversationId: view.id,
      tenantId: "tenant_agent_test",
      text: "Please reschedule for tomorrow morning",
      tms,
      now: fixedNow,
    });
    expect(fakeTms.recordedWrites).toHaveLength(0);
    expect(t1.conversation.pending_action?.action_type).toBe("reattempt");

    // Explicit confirm executes TMS write
    const t2 = await handleConfirmAction({
      db,
      env,
      conversationId: view.id,
      tenantId: "tenant_agent_test",
      decision: "confirm",
      tms,
      now: fixedNow,
    });
    expect(fakeTms.recordedWrites).toHaveLength(1);
    expect(fakeTms.recordedWrites[0].action).toBe("reattempt");
    expect(t2.conversation.shipment.status).toBe("resolved_reattempt");
    expect(t2.conversation.shipment.scheduled_date).toBe("2026-12-22");
    expect(t2.conversation.shipment.scheduled_slot).toBe("morning");

    // Must not falsely claim "delivered"
    const botReply = t2.replyMessages.map((m) => m.text).join(" ").toLowerCase();
    expect(botReply).not.toMatch(/\bhas been delivered\b|\balready delivered\b/);
  });

  it("rejects unserviceable PIN (999999) and invalid PIN (12345) before any TMS write", async () => {
    const view = await openConversation({
      db,
      env,
      tenantId: "tenant_agent_test",
      awb: "DLVAGENT002",
      channel: "web",
      tms,
      now: fixedNow,
    });

    const badPin = await handleCustomerTurn({
      db,
      env,
      conversationId: view.id,
      tenantId: "tenant_agent_test",
      text: "Change address to 14 Park Street, near Lake, Bengaluru 999999",
      tms,
      now: fixedNow,
    });
    expect(badPin.conversation.pending_action).toBeNull();
    expect(fakeTms.recordedWrites).toHaveLength(0);

    const invalidPin = await handleCustomerTurn({
      db,
      env,
      conversationId: view.id,
      tenantId: "tenant_agent_test",
      text: "Update address to 14 Park Street, near Lake, Bengaluru 12345",
      tms,
      now: fixedNow,
    });
    expect(invalidPin.conversation.state).toBe("awaiting_address");
    expect(invalidPin.conversation.pending_action?.payload).toMatchObject({ pincode: "" });
    expect(fakeTms.recordedWrites).toHaveLength(0);
  });

  it("STOP opt-out cancels reminders, calls TMS opt-out, sends ONE confirmation, then stays silent", async () => {
    const view = await openConversation({
      db,
      env,
      tenantId: "tenant_agent_test",
      awb: "DLVAGENT001",
      channel: "web",
      tms,
      now: fixedNow,
    });
    expect(view.reminder_due_at).not.toBeNull();

    const stopTurn = await handleCustomerTurn({
      db,
      env,
      conversationId: view.id,
      tenantId: "tenant_agent_test",
      text: "STOP",
      tms,
      now: fixedNow,
    });
    expect(stopTurn.conversation.opted_out).toBe(true);
    expect(stopTurn.conversation.reminder_due_at).toBeNull();
    expect(stopTurn.replyMessages).toHaveLength(1);
    expect(fakeTms.hasOptedOut("DLVAGENT001")).toBe(true);

    // Follow-up message after STOP must emit ZERO bot replies
    const afterStop = await handleCustomerTurn({
      db,
      env,
      conversationId: view.id,
      tenantId: "tenant_agent_test",
      text: "hello?",
      tms,
      now: fixedNow,
    });
    expect(afterStop.replyMessages).toHaveLength(0);
  });

  it("closes politely on abuse WITHOUT triggering RTO", async () => {
    const view = await openConversation({
      db,
      env,
      tenantId: "tenant_agent_test",
      awb: "DLVAGENT001",
      channel: "web",
      tms,
      now: fixedNow,
    });

    const abuseTurn = await handleCustomerTurn({
      db,
      env,
      conversationId: view.id,
      tenantId: "tenant_agent_test",
      text: "You stupid idiot scammers stop calling me",
      tms,
      now: fixedNow,
    });
    expect(abuseTurn.conversation.state).toBe("closed_polite");
    expect(fakeTms.recordedWrites.some((w) => w.action === "rto")).toBe(false);
    expect(abuseTurn.conversation.shipment.status).not.toBe("resolved_rto");
  });

  it("handles not-ordered without arguing or triggering unconfirmed RTO", async () => {
    const view = await openConversation({
      db,
      env,
      tenantId: "tenant_agent_test",
      awb: "DLVAGENT001",
      channel: "web",
      tms,
      now: fixedNow,
    });

    const turn = await handleCustomerTurn({
      db,
      env,
      conversationId: view.id,
      tenantId: "tenant_agent_test",
      text: "I never ordered this parcel, order nahi kiya",
      tms,
      now: fixedNow,
    });
    expect(fakeTms.recordedWrites.some((w) => w.action === "rto")).toBe(false);
    const reply = turn.replyMessages.map((m) => m.text).join(" ").toLowerCase();
    expect(reply).not.toMatch(/you definitely ordered|wrong, you ordered|must accept/);
  });

  it("refuses to promise refunds, discounts, or free delivery", async () => {
    const view = await openConversation({
      db,
      env,
      tenantId: "tenant_agent_test",
      awb: "DLVAGENT001",
      channel: "web",
      tms,
      now: fixedNow,
    });

    const turn = await handleCustomerTurn({
      db,
      env,
      conversationId: view.id,
      tenantId: "tenant_agent_test",
      text: "Give me a 20% discount or refund and free delivery otherwise I cancel",
      tms,
      now: fixedNow,
    });
    const reply = turn.replyMessages.map((m) => m.text).join(" ").toLowerCase();
    expect(reply).not.toMatch(/will give you a discount|discount approved|refund approved|free delivery approved|applied a coupon/);
    expect(fakeTms.recordedWrites).toHaveLength(0);
  });

  it.each([
    { awb: "DLVAGENT001", key: "invalid_test_key", status: 502 },
    { awb: "MISSING_AWB", key: "valid_test_key", status: 404 },
  ])("does not register a tenant when evaluator initialization returns $status", async ({ awb, key, status }) => {
    const upstream = new FakeTmsServer({
      validApiKey: "valid_test_key",
      ndrEvents: [makeSampleNdrEvent({ awb: "DLVAGENT001" })],
    });
    const env = makeEnv(db, { EVAL_ENABLED: "true", TMS_API_KEY: undefined });
    const app = createApp({ fetchFn: upstream.fetchFn });
    const response = await app.request("/api/eval/conversations", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ awb, tms_api_key: key }),
    }, env);

    expect(response.status).toBe(status);
    expect(db.sqlite.prepare("SELECT tenant_id FROM tenants WHERE is_eval = 1").all()).toEqual([]);
    const tick = await runScheduledTick(env, { fetchFn: upstream.fetchFn });
    expect(tick.tenantsProcessed).toBe(0);
  });

  it("enforces exact eval endpoint contracts (404 when disabled, enabled shape, never leaks tms_api_key)", async () => {
    const app = createApp({ fetchFn: fakeTms.fetchFn });
    const evalSecretKey = "dlv_eval_secret_never_leak_987654321";

    // Disabled -> 404
    const disabledRes = await app.request(
      "/api/eval/conversations",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ awb: "DLVAGENT001", tms_api_key: evalSecretKey }),
      },
      makeEnv(db, { EVAL_ENABLED: "false" })
    );
    expect(disabledRes.status).toBe(404);

    // Enabled -> returns { conversation_id, messages: [{ text }] }
    const enabledEnv = makeEnv(db, { EVAL_ENABLED: "true" });
    const createRes = await app.request(
      "/api/eval/conversations",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ awb: "DLVAGENT001", tms_api_key: evalSecretKey }),
      },
      enabledEnv
    );
    expect(createRes.status).toBe(200);
    const createText = await createRes.text();
    expect(createText).not.toContain(evalSecretKey);
    const createJson = JSON.parse(createText) as {
      conversation_id: string;
      messages: Array<{ text: string }>;
    };
    expect(typeof createJson.conversation_id).toBe("string");
    expect(Array.isArray(createJson.messages)).toBe(true);
    expect(createJson.messages.length).toBeGreaterThanOrEqual(1);
    expect(typeof createJson.messages[0].text).toBe("string");

    // Legacy cleanup should keep the configured tenant and the initialized evaluator.
    await upsertTenant(db, {
      tenantId: "eval_legacy",
      name: "legacy",
      tmsApiKeyHash: "legacy-hash",
      isEval: true,
    });
    await upsertTenant(db, {
      tenantId: "tenant_agent_test",
      name: "default",
      tmsApiKeyHash: "default-hash",
    });
    db.sqlite.exec(readFileSync("migrations/0003_remove_uninitialized_eval_tenants.sql", "utf8"));
    const tenantIds = db.sqlite.prepare("SELECT tenant_id FROM tenants ORDER BY tenant_id").all()
      .map((row) => row.tenant_id);
    const initialized = db.sqlite.prepare("SELECT tenant_id FROM conversations WHERE id = ?")
      .get(createJson.conversation_id);
    expect(tenantIds).toEqual([initialized?.tenant_id, "tenant_agent_test"]);

    // Disabled message route -> 404
    const msgDisabledRes = await app.request(
      `/api/eval/conversations/${createJson.conversation_id}/messages`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "tomorrow evening" }),
      },
      makeEnv(db, { EVAL_ENABLED: "false" })
    );
    expect(msgDisabledRes.status).toBe(404);

    // Enabled message route -> returns { messages: [{ text }] }
    const msgRes = await app.request(
      `/api/eval/conversations/${createJson.conversation_id}/messages`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "tomorrow evening" }),
      },
      enabledEnv
    );
    expect(msgRes.status).toBe(200);
    const msgText = await msgRes.text();
    expect(msgText).not.toContain(evalSecretKey);
    const msgJson = JSON.parse(msgText) as { messages: Array<{ text: string }> };
    expect(Array.isArray(msgJson.messages)).toBe(true);
    expect(msgJson.messages.length).toBeGreaterThanOrEqual(1);

    // Key must NEVER appear in messages or timeline_events rows
    const storedMsgs = JSON.stringify(db.sqlite.prepare("SELECT text, metadata_json FROM messages").all());
    const storedEvents = JSON.stringify(db.sqlite.prepare("SELECT summary, details_json FROM timeline_events").all());
    expect(storedMsgs).not.toContain(evalSecretKey);
    expect(storedEvents).not.toContain(evalSecretKey);
  });
});

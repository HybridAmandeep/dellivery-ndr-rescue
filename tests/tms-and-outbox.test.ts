import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { Env } from "../src/worker/env";
import { createFakeD1 } from "./helpers/fake-d1";
import { FakeTmsServer, makeSampleNdrEvent } from "./helpers/fake-tms";
import {
  clearInMemoryRateLimits,
  TmsClient,
  TmsClientError,
} from "../src/worker/tms/client";
import {
  persistAndExecuteWrite,
  retryPendingWrites,
} from "../src/worker/tms/outbox";
import { pollNdrFeed, sweepReminders } from "../src/worker/jobs/poller";
import {
  appendMessage,
  getOrCreateConversation,
  getShipmentById,
  listMessages,
  listTimelineEvents,
  listTmsWrites,
  updateConversation,
  upsertShipmentFromTms,
} from "../src/worker/db/repo";

function makeEnv(db: D1Database, baseUrl = "https://tms.test"): Env {
  return {
    DB: db,
    TMS_BASE_URL: baseUrl,
    TMS_API_KEY: "dlv_test_secret_key_123456",
    TMS_TENANT_ID: "tenant_test",
    EVAL_ENABLED: "false",
    REMINDER_DELAY_MINUTES: "15",
    ESCALATION_AFTER_REMINDER_MINUTES: "30",
    SESSION_SECRET: "test-session-secret-0123456789abcdef",
  };
}

describe("TMS client, outbox idempotency, poller, and reminders", () => {
  let db: D1Database & { close: () => void; sqlite: { prepare: (s: string) => { get: (...a: unknown[]) => unknown; all: (...a: unknown[]) => unknown[] } } };
  let env: Env;

  beforeEach(() => {
    clearInMemoryRateLimits();
    db = createFakeD1(true) as typeof db;
    env = makeEnv(db);
  });

  afterEach(() => {
    db.close();
  });

  it("enforces 30 req/min sliding window rate limit using D1 tracker", async () => {
    const fakeTms = new FakeTmsServer({
      ndrEvents: [makeSampleNdrEvent()],
    });
    let currentNow = 1_700_000_000_000;
    const sleeps: number[] = [];

    const client = new TmsClient({
      baseUrl: fakeTms.baseUrl,
      apiKey: "dlv_test_rl_key_1",
      db,
      fetchFn: fakeTms.fetchFn,
      nowFn: () => currentNow,
      sleepFn: async (ms) => {
        sleeps.push(ms);
        currentNow += ms;
      },
      maxRequestsPerMinute: 30,
    });

    for (let i = 0; i < 31; i++) {
      await client.checkPincode("560038");
      currentNow += 100;
    }

    expect(sleeps.length).toBeGreaterThanOrEqual(1);
    expect(sleeps[0]).toBeGreaterThan(50_000);
    expect(sleeps[0]).toBeLessThanOrEqual(60_000);
    expect(fakeTms.requests).toHaveLength(31);
  });

  it("respects Retry-After header on HTTP 429 and retries cleanly", async () => {
    const fakeTms = new FakeTmsServer({
      fail429Count: 1,
      retryAfterHeader: "3",
    });
    const sleeps: number[] = [];

    const client = new TmsClient({
      baseUrl: fakeTms.baseUrl,
      apiKey: "dlv_test_429_key",
      db: null,
      fetchFn: fakeTms.fetchFn,
      sleepFn: async (ms) => {
        sleeps.push(ms);
      },
    });

    const res = await client.checkPincode("560038");
    expect(res.serviceable).toBe(true);
    expect(fakeTms.requests).toHaveLength(2);
    // First wait honors Retry-After: 3 (3000ms)
    expect(sleeps[0]).toBe(3000);
  });

  it("retries transient 5xx errors with bounded exponential backoff + jitter", async () => {
    const fakeTms = new FakeTmsServer({
      fail500Count: 2,
    });
    const sleeps: number[] = [];

    const client = new TmsClient({
      baseUrl: fakeTms.baseUrl,
      apiKey: "dlv_test_500_key",
      db: null,
      fetchFn: fakeTms.fetchFn,
      baseBackoffMs: 100,
      maxBackoffMs: 500,
      maxRetries: 3,
      sleepFn: async (ms) => {
        sleeps.push(ms);
      },
    });

    const res = await client.checkPincode("560038");
    expect(res.serviceable).toBe(true);
    expect(sleeps).toHaveLength(2);
    expect(sleeps[0]).toBeGreaterThanOrEqual(100);
    expect(sleeps[0]).toBeLessThanOrEqual(125);
    expect(sleeps[1]).toBeGreaterThanOrEqual(200);
    expect(sleeps[1]).toBeLessThanOrEqual(250);

    // Exhaustion throws retryable TmsClientError
    fakeTms.fail500Count = 10;
    await expect(client.checkPincode("560038")).rejects.toBeInstanceOf(TmsClientError);
  });

  it("redacts API keys and phone numbers from TmsClientError messages", async () => {
    const secret = "dlv_super_secret_token_999999";
    const client = new TmsClient({
      baseUrl: "https://tms.test",
      apiKey: secret,
      db: null,
      maxRetries: 0,
      fetchFn: async () =>
        new Response(
          JSON.stringify({ error: `Bad request for ${secret} phone 9876543210` }),
          { status: 400, headers: { "Content-Type": "application/json" } }
        ),
    });

    try {
      await client.checkPincode("560038");
      expect.unreachable("should have thrown");
    } catch (err) {
      const msg = (err as Error).message;
      expect(msg).not.toContain(secret);
      expect(msg).not.toContain("9876543210");
    }
  });

  it("paginates GET /v1/ndr across next_page and deduplicates on (tenant_id, ndr_id)", async () => {
    const events = Array.from({ length: 55 }, (_, i) =>
      makeSampleNdrEvent({
        ndr_id: `NDR-${2000 + i}`,
        awb: `DLV20000${String(i).padStart(3, "0")}`,
      })
    );
    const fakeTms = new FakeTmsServer({ ndrEvents: events });

    const firstPoll = await pollNdrFeed({
      db,
      env,
      tenantId: "tenant_test",
      apiKey: "dlv_test_poll_key",
      maxPages: 5,
      fetchFn: fakeTms.fetchFn,
      sleepFn: async () => {},
    });

    expect(firstPoll.pagesFetched).toBe(2);
    expect(firstPoll.fetched).toBe(55);
    expect(firstPoll.inserted).toBe(55);
    expect(firstPoll.skipped).toBe(0);

    // Re-poll exact same feed — 0 duplicates inserted
    const secondPoll = await pollNdrFeed({
      db,
      env,
      tenantId: "tenant_test",
      apiKey: "dlv_test_poll_key",
      maxPages: 5,
      fetchFn: fakeTms.fetchFn,
      sleepFn: async () => {},
    });

    expect(secondPoll.fetched).toBe(55);
    expect(secondPoll.inserted).toBe(0);
    expect(secondPoll.skipped).toBe(55);
  });

  it("persists outbox row to tms_writes BEFORE outbound HTTP POST is executed", async () => {
    const evt = makeSampleNdrEvent({ ndr_id: "NDR-PRE-1", awb: "DLVPRE001" });
    const { shipment } = await upsertShipmentFromTms(db, "tenant_test", evt);
    let sawOutboxRowBeforeSend = false;
    let statusAtSend: string | null = null;

    const client = new TmsClient({
      baseUrl: "https://tms.test",
      apiKey: "dlv_test_outbox",
      db: null,
      sleepFn: async () => {},
      fetchFn: async (_url, init) => {
        const key = new Headers(init?.headers).get("Idempotency-Key");
        const row = db.sqlite
          .prepare("SELECT status, payload_json, idempotency_key FROM tms_writes WHERE idempotency_key = ?")
          .get(key) as { status: string; payload_json: string; idempotency_key: string } | undefined;
        sawOutboxRowBeforeSend = Boolean(row);
        statusAtSend = row?.status ?? null;
        return new Response(JSON.stringify({ ok: true, status: "reattempt_scheduled" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    });

    const res = await persistAndExecuteWrite({
      db,
      tms: client,
      tenantId: "tenant_test",
      shipmentId: shipment.id,
      awb: shipment.awb,
      actionType: "reattempt",
      payload: { date: "2026-12-23", slot: "morning" },
    });

    expect(sawOutboxRowBeforeSend).toBe(true);
    expect(statusAtSend).toBe("in_flight");
    expect(res.confirmed).toBe(true);

    const updatedShipment = await getShipmentById(db, "tenant_test", shipment.id);
    expect(updatedShipment?.status).toBe("resolved_reattempt");
    expect(updatedShipment?.scheduled_date).toBe("2026-12-23");
    expect(updatedShipment?.scheduled_slot).toBe("morning");

    // Calling again with same payload returns alreadyConfirmed without firing a second POST
    const replay = await persistAndExecuteWrite({
      db,
      tms: client,
      tenantId: "tenant_test",
      shipmentId: shipment.id,
      awb: shipment.awb,
      actionType: "reattempt",
      payload: { date: "2026-12-23", slot: "morning" },
    });
    expect(replay.alreadyConfirmed).toBe(true);
  });

  it("handles lost-write-response safely: records ONLY 1 TMS write with exact same Idempotency-Key and payload", async () => {
    const evt = makeSampleNdrEvent({ ndr_id: "NDR-LOST-1", awb: "DLVLOST01" });
    const { shipment } = await upsertShipmentFromTms(db, "tenant_test", evt);
    const fakeTms = new FakeTmsServer({
      ndrEvents: [evt],
      // Server executes & records the write, then drops the socket before HTTP 200!
      lostWriteResponseCount: 1,
    });

    // maxRetries: 0 simulates immediate client/worker crash or request timeout
    const clientNoRetry = new TmsClient({
      baseUrl: fakeTms.baseUrl,
      apiKey: "dlv_test_lost",
      db: null,
      maxRetries: 0,
      fetchFn: fakeTms.fetchFn,
      sleepFn: async () => {},
    });

    const firstAttempt = await persistAndExecuteWrite({
      db,
      tms: clientNoRetry,
      tenantId: "tenant_test",
      shipmentId: shipment.id,
      awb: shipment.awb,
      actionType: "reattempt",
      payload: { date: "2026-12-23", slot: "evening" },
    });

    // Must NOT be falsely marked confirmed when response was lost!
    expect(firstAttempt.confirmed).toBe(false);
    expect(firstAttempt.permanentFailure).toBe(false);
    expect(firstAttempt.write.status).toBe("needs_retry");
    expect(fakeTms.recordedWrites).toHaveLength(1);

    const shipmentAfterLost = await getShipmentById(db, "tenant_test", shipment.id);
    expect(shipmentAfterLost?.status).not.toBe("resolved_reattempt");

    // Simulate process restart and replay via retryPendingWrites
    const clientRetry = new TmsClient({
      baseUrl: fakeTms.baseUrl,
      apiKey: "dlv_test_lost",
      db: null,
      maxRetries: 2,
      fetchFn: fakeTms.fetchFn,
      sleepFn: async () => {},
    });

    const batch = await retryPendingWrites(db, clientRetry, "tenant_test", 10);
    expect(batch.processed).toBe(1);
    expect(batch.confirmed).toBe(1);
    expect(batch.needsRetry).toBe(0);

    // Proof of idempotency: TWO HTTP POSTs reached the server, ONLY ONE write recorded!
    expect(fakeTms.rawPostAttempts).toHaveLength(2);
    expect(fakeTms.recordedWrites).toHaveLength(1);
    expect(fakeTms.rawPostAttempts[0].idempotencyKey).toBe(
      fakeTms.rawPostAttempts[1].idempotencyKey
    );
    expect(fakeTms.rawPostAttempts[0].idempotencyKey).toBe(firstAttempt.write.idempotency_key);

    // Exact same JSON payload resent
    const postBodies = fakeTms.requests
      .filter((r) => r.method === "POST")
      .map((r) => r.body);
    expect(postBodies).toHaveLength(2);
    expect(postBodies[0]).toBe(postBodies[1]);

    const shipmentAfterRetry = await getShipmentById(db, "tenant_test", shipment.id);
    expect(shipmentAfterRetry?.status).toBe("resolved_reattempt");

    const writes = await listTmsWrites(db, "tenant_test", shipment.id);
    expect(writes).toHaveLength(1);
    expect(writes[0].status).toBe("confirmed");
    expect(writes[0].attempts).toBe(2);
  });

  it("marks 4xx errors as failed_permanent and skips them in retryPendingWrites", async () => {
    const evt = makeSampleNdrEvent({ ndr_id: "NDR-400-1", awb: "DLV400001" });
    const { shipment } = await upsertShipmentFromTms(db, "tenant_test", evt);
    const fakeTms = new FakeTmsServer({
      ndrEvents: [evt],
      permanent400Message: "Invalid delivery slot",
    });

    const client = new TmsClient({
      baseUrl: fakeTms.baseUrl,
      apiKey: "dlv_test_400",
      db: null,
      fetchFn: fakeTms.fetchFn,
      sleepFn: async () => {},
    });

    const res = await persistAndExecuteWrite({
      db,
      tms: client,
      tenantId: "tenant_test",
      shipmentId: shipment.id,
      awb: shipment.awb,
      actionType: "reattempt",
      payload: { date: "2026-12-23", slot: "morning" },
    });

    expect(res.confirmed).toBe(false);
    expect(res.permanentFailure).toBe(true);
    expect(res.write.status).toBe("failed_permanent");

    const batch = await retryPendingWrites(db, client, "tenant_test", 10);
    expect(batch.processed).toBe(0);
  });

  it("sends AT MOST ONE reminder, escalates after window, and suppresses on takeover/opt-out", async () => {
    const baseMs = Date.parse("2026-12-21T06:00:00Z");
    const dueIso = new Date(baseMs + 15 * 60_000).toISOString();

    // Case 1: active unresponsive -> gets 1 reminder, then escalates
    const e1 = makeSampleNdrEvent({ ndr_id: "NDR-R1", awb: "DLVREM001" });
    const { shipment: s1 } = await upsertShipmentFromTms(db, "tenant_test", e1);
    const { conversation: c1 } = await getOrCreateConversation(db, {
      tenantId: "tenant_test",
      shipmentId: s1.id,
      awb: s1.awb,
      reminderDueAt: dueIso,
      now: new Date(baseMs).toISOString(),
    });

    // Case 2: bot_paused (human takeover) -> suppressed
    const e2 = makeSampleNdrEvent({ ndr_id: "NDR-R2", awb: "DLVREM002" });
    const { shipment: s2 } = await upsertShipmentFromTms(db, "tenant_test", e2);
    const { conversation: c2 } = await getOrCreateConversation(db, {
      tenantId: "tenant_test",
      shipmentId: s2.id,
      awb: s2.awb,
      reminderDueAt: dueIso,
      now: new Date(baseMs).toISOString(),
    });
    await updateConversation(db, c2.id, "tenant_test", { bot_paused: 1 });

    // Case 3: opted_out -> suppressed
    const e3 = makeSampleNdrEvent({ ndr_id: "NDR-R3", awb: "DLVREM003" });
    const { shipment: s3 } = await upsertShipmentFromTms(db, "tenant_test", e3);
    const { conversation: c3 } = await getOrCreateConversation(db, {
      tenantId: "tenant_test",
      shipmentId: s3.id,
      awb: s3.awb,
      reminderDueAt: dueIso,
      now: new Date(baseMs).toISOString(),
    });
    await updateConversation(db, c3.id, "tenant_test", { opted_out: 1 });

    // Sweep at +16 min -> only c1 gets reminded
    const sweep1 = await sweepReminders({
      db,
      env,
      tenantId: "tenant_test",
      nowMs: baseMs + 16 * 60_000,
    });
    expect(sweep1.remindersSent).toBe(1);
    expect(sweep1.escalated).toBe(0);

    // Sweep again at +25 min -> still NO second reminder!
    const sweep2 = await sweepReminders({
      db,
      env,
      tenantId: "tenant_test",
      nowMs: baseMs + 25 * 60_000,
    });
    expect(sweep2.remindersSent).toBe(0);
    expect(sweep2.escalated).toBe(0);

    const msgs1 = await listMessages(db, "tenant_test", c1.id);
    expect(msgs1.filter((m) => m.sender === "bot")).toHaveLength(1);
    expect((await listMessages(db, "tenant_test", c2.id))).toHaveLength(0);
    expect((await listMessages(db, "tenant_test", c3.id))).toHaveLength(0);

    // Sweep at +47 min (> 30 min after reminder at +16 min) -> c1 escalates!
    const sweep3 = await sweepReminders({
      db,
      env,
      tenantId: "tenant_test",
      nowMs: baseMs + 47 * 60_000,
    });
    expect(sweep3.remindersSent).toBe(0);
    expect(sweep3.escalated).toBe(1);

    const s1After = await getShipmentById(db, "tenant_test", s1.id);
    expect(s1After?.status).toBe("escalated");

    const timeline = await listTimelineEvents(db, "tenant_test", s1.id);
    expect(timeline.some((t) => t.event_type === "reminder_sent")).toBe(true);
    expect(timeline.some((t) => t.event_type === "escalated")).toBe(true);

    // Verify customer reply after reminder prevents escalation
    const e4 = makeSampleNdrEvent({ ndr_id: "NDR-R4", awb: "DLVREM004" });
    const { shipment: s4 } = await upsertShipmentFromTms(db, "tenant_test", e4);
    const { conversation: c4 } = await getOrCreateConversation(db, {
      tenantId: "tenant_test",
      shipmentId: s4.id,
      awb: s4.awb,
      reminderDueAt: dueIso,
      now: new Date(baseMs).toISOString(),
    });
    await sweepReminders({ db, env, tenantId: "tenant_test", nowMs: baseMs + 16 * 60_000 });
    await appendMessage(db, {
      tenantId: "tenant_test",
      conversationId: c4.id,
      sender: "customer",
      text: "kal bhejo",
      language: "hinglish",
      createdAt: new Date(baseMs + 20 * 60_000).toISOString(),
    });
    const sweep4 = await sweepReminders({
      db,
      env,
      tenantId: "tenant_test",
      nowMs: baseMs + 60 * 60_000,
    });
    expect(sweep4.escalated).toBe(0);
  });
});

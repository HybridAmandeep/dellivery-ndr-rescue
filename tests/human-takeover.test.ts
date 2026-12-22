import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Env } from "../src/worker/env";
import { createApp } from "../src/worker/index";
import { createFakeD1 } from "./helpers/fake-d1";
import { FakeTmsServer, makeSampleNdrEvent } from "./helpers/fake-tms";

function makeEnv(db: D1Database, baseUrl: string): Env {
  return {
    DB: db,
    TMS_BASE_URL: baseUrl,
    TMS_API_KEY: "dlv_test_takeover_key_12345",
    TMS_TENANT_ID: "tenant_takeover_test",
    OPS_USERNAME: "ops",
    OPS_PASSWORD: "takeover-ops-password",
    SESSION_SECRET: "takeover-session-secret-0123456789",
    REMINDER_DELAY_MINUTES: "15",
  };
}

const OPS_AUTH = { Authorization: "Bearer takeover-ops-password", "Content-Type": "application/json" };

describe("Human takeover end-to-end behavior", () => {
  let db: D1Database & { close: () => void };
  let fakeTms: FakeTmsServer;
  let env: Env;
  let app: ReturnType<typeof createApp>;

  beforeEach(() => {
    db = createFakeD1(true) as typeof db;
    fakeTms = new FakeTmsServer({
      ndrEvents: [
        makeSampleNdrEvent({ ndr_id: "NDR-T1", awb: "DLVTKO001", brand: "Wakefit" }),
        makeSampleNdrEvent({ ndr_id: "NDR-T2", awb: "DLVTKO002", brand: "boAt" }),
      ],
    });
    env = makeEnv(db, fakeTms.baseUrl);
    app = createApp({ fetchFn: fakeTms.fetchFn });
  });

  afterEach(() => {
    db.close();
  });

  it("pauses bot/reminders/TMS writes only for target shipment, keeps customer messaging open, delivers ops reply, and resumes cleanly", async () => {
    // Open two separate shipments
    const o1 = await app.request(
      "/api/chat/conversations",
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ awb: "DLVTKO001" }) },
      env
    );
    const c1 = (await o1.json()) as { id: string; reminder_due_at: string | null };
    expect(c1.reminder_due_at).not.toBeNull();

    const o2 = await app.request(
      "/api/chat/conversations",
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ awb: "DLVTKO002" }) },
      env
    );
    const c2 = (await o2.json()) as { id: string };

    // Customer cannot invoke Ops takeover/reply
    const unauth = await app.request(
      `/api/ops/cases/${c1.id}/takeover`,
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ paused: true }) },
      env
    );
    expect(unauth.status).toBe(401);

    // Ops pauses bot on shipment 1 ONLY
    const tk = await app.request(
      `/api/ops/cases/${c1.id}/takeover`,
      { method: "POST", headers: OPS_AUTH, body: JSON.stringify({ paused: true, note: "Manual check" }) },
      env
    );
    expect(tk.status).toBe(200);
    const tkView = (await tk.json()) as { conversation: { bot_paused: boolean; reminder_due_at: string | null } };
    expect(tkView.conversation.bot_paused).toBe(true);
    expect(tkView.conversation.reminder_due_at).toBeNull();

    // Customer CAN still send messages on shipment 1; persisted, 0 bot replies, 0 TMS writes!
    const cm = await app.request(
      `/api/chat/conversations/${c1.id}/messages`,
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: "Tomorrow morning please" }) },
      env
    );
    expect(cm.status).toBe(200);
    const cmBody = (await cm.json()) as {
      reply_messages: Array<{ text: string }>;
      conversation: { bot_paused: boolean; messages: Array<{ sender: string; text: string }> };
    };
    expect(cmBody.reply_messages).toHaveLength(0);
    expect(cmBody.conversation.bot_paused).toBe(true);
    expect(cmBody.conversation.messages.some((m) => m.sender === "customer" && m.text === "Tomorrow morning please")).toBe(true);
    expect(fakeTms.recordedWrites).toHaveLength(0);

    // Separate shipment 2 remains UNAFFECTED and still gets automated bot handling
    const c2Msg = await app.request(
      `/api/chat/conversations/${c2.id}/messages`,
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: "Tomorrow morning please" }) },
      env
    );
    const c2Body = (await c2Msg.json()) as { reply_messages: Array<{ text: string }>; conversation: { bot_paused: boolean } };
    expect(c2Body.conversation.bot_paused).toBe(false);
    expect(c2Body.reply_messages.length).toBeGreaterThan(0);

    // Ops sends human reply on shipment 1 -> visible via customer GET endpoint
    const opRep = await app.request(
      `/api/ops/cases/${c1.id}/reply`,
      { method: "POST", headers: OPS_AUTH, body: JSON.stringify({ text: "Hi, I am checking with the hub now." }) },
      env
    );
    expect(opRep.status).toBe(200);

    const custPoll = await app.request(`/api/chat/conversations/${c1.id}`, {}, env);
    const custView = (await custPoll.json()) as { messages: Array<{ sender: string; text: string }> };
    expect(
      custView.messages.some((m) => m.sender === "ops" && m.text === "Hi, I am checking with the hub now.")
    ).toBe(true);

    // Resume bot -> preserves full history & restores automated handling
    const resume = await app.request(
      `/api/ops/cases/${c1.id}/takeover`,
      { method: "POST", headers: OPS_AUTH, body: JSON.stringify({ paused: false }) },
      env
    );
    expect(resume.status).toBe(200);

    const afterResume = await app.request(
      `/api/chat/conversations/${c1.id}/messages`,
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: "Tomorrow evening please" }) },
      env
    );
    const resumedBody = (await afterResume.json()) as {
      reply_messages: Array<{ text: string }>;
      conversation: { bot_paused: boolean; messages: Array<{ sender: string; text: string }> };
    };
    expect(resumedBody.conversation.bot_paused).toBe(false);
    expect(resumedBody.reply_messages.length).toBeGreaterThan(0);
    // Full history preserved (customer + ops + new bot messages)
    expect(resumedBody.conversation.messages.some((m) => m.sender === "ops")).toBe(true);
    expect(resumedBody.conversation.messages.some((m) => m.sender === "customer" && m.text === "Tomorrow morning please")).toBe(true);
    expect(fakeTms.recordedWrites).toHaveLength(0);
  });

  it("blocks Ops replies after STOP opt-out", async () => {
    const o1 = await app.request(
      "/api/chat/conversations",
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ awb: "DLVTKO001" }) },
      env
    );
    const c1 = (await o1.json()) as { id: string };

    await app.request(
      `/api/chat/conversations/${c1.id}/messages`,
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: "STOP" }) },
      env
    );

    const opRep = await app.request(
      `/api/ops/cases/${c1.id}/reply`,
      { method: "POST", headers: OPS_AUTH, body: JSON.stringify({ text: "Are you sure?" }) },
      env
    );
    expect(opRep.status).toBe(409);
  });

  it("keeps Customer Chat composer enabled during human takeover and wired for live sync", () => {
    const chatSrc = readFileSync(resolve(process.cwd(), "src/web/components/CustomerChatView.tsx"), "utf8");
    const composerLine = chatSrc.match(/const composerDisabled\s*=\s*[^;]+;/)?.[0] ?? "";
    expect(composerLine).not.toBe("");
    expect(composerLine).not.toContain("isBotPaused");
    expect(composerLine).toContain("isOptedOut");
    expect(composerLine).toContain("isClosedPolite");
    expect(chatSrc).toContain("fetchConversation(convId)");

    const opsDetailSrc = readFileSync(resolve(process.cwd(), "src/web/components/OpsCaseDetailView.tsx"), "utf8");
    expect(opsDetailSrc).toContain('new EventSource("/api/ops/stream")');
  });
});

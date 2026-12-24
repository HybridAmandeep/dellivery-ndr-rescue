import { Hono } from "hono";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import { z } from "zod";
import type {
  LanguagePreference,
  OpsCaseDetailView,
  PincodeCheckResult,
  TmsActionPayload,
  TmsActionType,
} from "@shared/contracts";
import type { Env } from "./env";
import {
  encryptSecret,
  redactPii,
  safeTimingEqual,
  sha256Hex,
} from "./db/crypto";
import {
  appendMessage,
  appendTimelineEvent,
  computeOpsKpis,
  createOpsSession,
  deleteOpsSession,
  getConversationRow,
  getTenantKey,
  listBrandSettings,
  listDemoCases,
  listOpsQueue,
  listTimelineEvents,
  listTmsWrites,
  updateConversation,
  upsertBrandSettings,
  upsertTenant,
  verifyOpsSession,
} from "./db/repo";
import { TmsClient, TmsClientError } from "./tms/client";
import { persistAndExecuteWrite } from "./tms/outbox";
import { pollNdrFeed, runScheduledTick, sweepReminders } from "./jobs/poller";
import { toIstTimestampIso, validateReattemptDate } from "./agent/dates";
import { localizeReminderMessage } from "./agent/language";
import {
  buildConversationView,
  handleConfirmAction,
  handleCustomerTurn,
  handleLanguageChange,
  openConversation,
} from "./agent/orchestrator";
import { reconcileShipmentWrites } from "./tms/reconcile";
import { getShipmentById, upsertShipmentFromTms } from "./db/repo";
import { publishOpsEvent, subscribeOpsEvents } from "./features/events";
import { getAdapterStatus } from "./features/messaging-adapters";
import {
  appendAuditLog,
  createActionToken,
  createPaymentRecord,
  listAuditLogs,
  markActionTokenUsed,
  resolveActionToken,
  updatePaymentRecordStatus,
} from "./features/ext-repo";

function isEvalEnabled(env: Env): boolean {
  return env.EVAL_ENABLED === "true" || env.ENABLE_EVAL_ENDPOINTS === "true";
}

const OPS_COOKIE = "dellivery_ops_session";

const evalCreateSchema = z.object({
  awb: z.string().trim().min(3).max(64),
  tms_api_key: z.string().trim().min(8).max(256),
});

const evalMessageSchema = z.object({
  text: z.string().max(4000),
});

const chatCreateSchema = z.object({
  awb: z.string().trim().min(3).max(64),
});

const chatMessageSchema = z.object({
  text: z.string().max(4000),
  structured: z.record(z.string(), z.unknown()).optional(),
});

const languageSchema = z.object({
  preference: z.enum(["auto", "en", "hinglish", "hi", "ta"]),
});

const confirmSchema = z.object({
  decision: z.enum(["confirm", "edit", "cancel"]),
  overridePayload: z.record(z.string(), z.unknown()).optional(),
});

const loginSchema = z.object({
  username: z.string().trim().min(1).max(64),
  password: z.string().min(1).max(256),
});

const takeoverSchema = z.object({
  paused: z.boolean(),
  note: z.string().max(500).optional(),
});

const opsReplySchema = z.object({
  text: z.string().trim().min(1).max(2000),
});

const correctActionSchema = z.object({
  action_type: z.enum(["reattempt", "address", "payment_mode", "rto"]),
  payload: z.record(z.string(), z.unknown()),
  note: z.string().trim().min(3).max(500),
});

const brandSettingsSchema = z.object({
  tone: z.enum(["warm", "concise", "formal"]).optional(),
  allowed_languages: z.array(z.enum(["en", "hinglish", "hi", "ta"])).min(1).optional(),
  allowed_actions: z
    .array(z.enum(["reattempt", "address", "payment_mode", "rto"]))
    .min(1)
    .optional(),
  max_ai_cost_inr: z.number().min(0.5).max(1000).optional(),
  reminder_delay_minutes: z.number().int().min(1).max(1440).optional(),
});

async function resolveDefaultTenant(env: Env): Promise<{ tenantId: string; apiKey: string } | null> {
  const apiKey = env.TMS_API_KEY?.trim();
  if (!apiKey) return null;
  const hash = await sha256Hex(apiKey);
  const tenantId = env.TMS_TENANT_ID?.trim() || `tenant_${hash.slice(0, 12)}`;
  await upsertTenant(env.DB, {
    tenantId,
    name: "default",
    tmsApiKeyHash: hash,
    tmsApiKeyEnc: null,
    isEval: false,
  });
  return { tenantId, apiKey };
}

function makeTmsClient(env: Env, apiKey: string, fetchFn?: typeof fetch): TmsClient {
  return new TmsClient({
    baseUrl: env.TMS_BASE_URL || "https://d2fx6o52qv8n2b.cloudfront.net",
    apiKey,
    db: env.DB,
    fetchFn,
  });
}

async function isOpsAuthenticated(
  c: { req: { header: (name: string) => string | undefined }; env: Env },
  cookieToken?: string
): Promise<{ authenticated: boolean; username: string | null }> {
  const authHeader = c.req.header("Authorization");
  const expectedPass = c.env.OPS_PASSWORD;
  if (authHeader?.startsWith("Bearer ") && expectedPass) {
    const token = authHeader.slice(7).trim();
    if (await safeTimingEqual(token, expectedPass)) {
      return { authenticated: true, username: c.env.OPS_USERNAME || "ops" };
    }
  }
  if (cookieToken) {
    const session = await verifyOpsSession(c.env.DB, cookieToken);
    if (session) return { authenticated: true, username: session.username };
  }
  return { authenticated: false, username: null };
}

export function createApp(opts?: { fetchFn?: typeof fetch }) {
  const app = new Hono<{ Bindings: Env }>();

  // Global safe error handler — never leak API keys, phones, or stack traces
  app.onError((err, c) => {
    const message = redactPii(err instanceof Error ? err.message : "Internal error");
    console.error(JSON.stringify({ level: "error", path: c.req.path, message }));
    return c.json({ error: "Internal server error" }, 500);
  });

  // Security headers on all API responses
  app.use("/api/*", async (c, next) => {
    await next();
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Cache-Control", "no-store");
  });

  // --- Health ---
  app.get("/api/health", async (c) => {
    let dbOk = false;
    try {
      await c.env.DB.prepare("SELECT 1").first();
      dbOk = true;
    } catch {
      dbOk = false;
    }
    return c.json({
      ok: dbOk,
      db: dbOk,
      tms_configured: Boolean(c.env.TMS_API_KEY?.trim()),
      eval_enabled: isEvalEnabled(c.env),
      gemini_configured: Boolean(c.env.GEMINI_API_KEY?.trim()),
      adapters: getAdapterStatus(c.env),
      time_ist: toIstTimestampIso(),
    });
  });

  // --- Exact Automated Evaluator Routes (gated by EVAL_ENABLED or ENABLE_EVAL_ENDPOINTS) ---
  app.post("/api/eval/conversations", async (c) => {
    if (!isEvalEnabled(c.env)) {
      return c.json({ error: "Not found" }, 404);
    }
    const raw = await c.req.json().catch(() => null);
    const parsed = evalCreateSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json({ error: "Invalid request: expected { awb, tms_api_key }" }, 400);
    }

    const { awb, tms_api_key } = parsed.data;
    const keyHash = await sha256Hex(tms_api_key);
    const tenantId = `eval_${keyHash.slice(0, 16)}`;
    const tms = makeTmsClient(c.env, tms_api_key, opts?.fetchFn);
    let view;
    try {
      view = await openConversation({
        db: c.env.DB,
        env: c.env,
        tenantId,
        awb,
        channel: "eval",
        tms,
      });
    } catch (err) {
      const msg = redactPii(err instanceof Error ? err.message : "Failed to load NDR");
      const status =
        (err instanceof TmsClientError && err.status === 404) ||
        msg.toLowerCase().includes("not found")
          ? 404
          : 502;
      return c.json({ error: msg }, status);
    }

    // Register only after initialization so rejected requests cannot add cron work.
    const encSecret = c.env.SESSION_SECRET || "dev-local-session-secret-change-in-prod";
    const tmsApiKeyEnc = await encryptSecret(tms_api_key, encSecret);
    await upsertTenant(c.env.DB, {
      tenantId,
      name: `eval-${tenantId}`,
      tmsApiKeyHash: keyHash,
      tmsApiKeyEnc,
      isEval: true,
    });

    return c.json({
      conversation_id: view.id,
      messages: view.messages
        .filter((m) => m.sender === "bot")
        .map((m) => ({ text: m.text })),
    });
  });

  app.post("/api/eval/conversations/:id/messages", async (c) => {
    if (!isEvalEnabled(c.env)) {
      return c.json({ error: "Not found" }, 404);
    }
    const conversationId = c.req.param("id");
    const raw = await c.req.json().catch(() => null);
    const parsed = evalMessageSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json({ error: "Invalid request: expected { text }" }, 400);
    }

    const conv = await getConversationRow(c.env.DB, conversationId);
    if (!conv || conv.channel !== "eval") {
      return c.json({ error: "Conversation not found" }, 404);
    }

    const tenantAuth = await getTenantKey(c.env.DB, c.env, conv.tenant_id);
    if (!tenantAuth) {
      return c.json({ error: "Tenant credentials unavailable" }, 500);
    }

    const tms = makeTmsClient(c.env, tenantAuth.apiKey, opts?.fetchFn);
    const { replyMessages } = await handleCustomerTurn({
      db: c.env.DB,
      env: c.env,
      conversationId,
      tenantId: conv.tenant_id,
      text: parsed.data.text,
      tms,
    });

    return c.json({
      messages: replyMessages.map((m) => ({ text: m.text })),
    });
  });

  // --- Customer Chat Routes ---
  app.get("/api/chat/demo-cases", async (c) => {
    const tenant = await resolveDefaultTenant(c.env);
    if (!tenant) {
      return c.json({ cases: [], tms_configured: false });
    }
    let cases = await listDemoCases(c.env.DB, tenant.tenantId, 12);
    if (cases.length === 0) {
      // Initial bounded sync so a fresh local DB immediately shows real sandbox cases
      try {
        await pollNdrFeed({
          db: c.env.DB,
          env: c.env,
          tenantId: tenant.tenantId,
          apiKey: tenant.apiKey,
          maxPages: 1,
          fetchFn: opts?.fetchFn,
        });
        cases = await listDemoCases(c.env.DB, tenant.tenantId, 12);
      } catch (err) {
        console.error(JSON.stringify({ level: "warn", msg: redactPii(String(err)) }));
      }
    }
    return c.json({ cases, tms_configured: true });
  });

  app.post("/api/chat/conversations", async (c) => {
    const tenant = await resolveDefaultTenant(c.env);
    if (!tenant) {
      return c.json({ error: "TMS sandbox key is not configured" }, 503);
    }
    const raw = await c.req.json().catch(() => null);
    const parsed = chatCreateSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json({ error: "Invalid AWB" }, 400);
    }
    const tms = makeTmsClient(c.env, tenant.apiKey, opts?.fetchFn);
    try {
      const view = await openConversation({
        db: c.env.DB,
        env: c.env,
        tenantId: tenant.tenantId,
        awb: parsed.data.awb,
        channel: "web",
        tms,
      });
      return c.json(view);
    } catch (err) {
      const msg = redactPii(err instanceof Error ? err.message : "Failed to open conversation");
      const status =
        (err instanceof TmsClientError && err.status === 404) ||
        msg.toLowerCase().includes("not found")
          ? 404
          : 502;
      return c.json({ error: msg }, status);
    }
  });

  app.get("/api/chat/conversations/:id", async (c) => {
    const id = c.req.param("id");
    const conv = await getConversationRow(c.env.DB, id);
    if (!conv || conv.channel !== "web") {
      return c.json({ error: "Conversation not found" }, 404);
    }
    const view = await buildConversationView(c.env.DB, conv.tenant_id, id);
    return c.json(view);
  });

  app.post("/api/chat/conversations/:id/messages", async (c) => {
    const id = c.req.param("id");
    const conv = await getConversationRow(c.env.DB, id);
    if (!conv || conv.channel !== "web") {
      return c.json({ error: "Conversation not found" }, 404);
    }
    const raw = await c.req.json().catch(() => null);
    const parsed = chatMessageSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json({ error: "Invalid message payload" }, 400);
    }
    const tenantAuth = await getTenantKey(c.env.DB, c.env, conv.tenant_id);
    if (!tenantAuth) {
      return c.json({ error: "TMS sandbox key is not configured" }, 503);
    }
    const tms = makeTmsClient(c.env, tenantAuth.apiKey, opts?.fetchFn);
    const { conversation, replyMessages } = await handleCustomerTurn({
      db: c.env.DB,
      env: c.env,
      conversationId: id,
      tenantId: conv.tenant_id,
      text: parsed.data.text,
      structured: parsed.data.structured,
      tms,
    });
    publishOpsEvent({
      type: "message",
      tenantId: conv.tenant_id,
      conversationId: id,
      awb: conv.awb,
      summary: `Customer message on ${conv.awb}`,
    });
    return c.json({ conversation, reply_messages: replyMessages });
  });

  app.post("/api/chat/conversations/:id/language", async (c) => {
    const id = c.req.param("id");
    const conv = await getConversationRow(c.env.DB, id);
    if (!conv || conv.channel !== "web") {
      return c.json({ error: "Conversation not found" }, 404);
    }
    const raw = await c.req.json().catch(() => null);
    const parsed = languageSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json({ error: "Invalid language preference" }, 400);
    }
    const view = await handleLanguageChange({
      db: c.env.DB,
      env: c.env,
      conversationId: id,
      tenantId: conv.tenant_id,
      preference: parsed.data.preference as LanguagePreference,
    });
    return c.json(view);
  });

  app.post("/api/chat/conversations/:id/confirm", async (c) => {
    const id = c.req.param("id");
    const conv = await getConversationRow(c.env.DB, id);
    if (!conv || conv.channel !== "web") {
      return c.json({ error: "Conversation not found" }, 404);
    }
    const raw = await c.req.json().catch(() => null);
    const parsed = confirmSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json({ error: "Invalid confirmation payload" }, 400);
    }
    const tenantAuth = await getTenantKey(c.env.DB, c.env, conv.tenant_id);
    if (!tenantAuth) {
      return c.json({ error: "TMS sandbox key is not configured" }, 503);
    }
    const tms = makeTmsClient(c.env, tenantAuth.apiKey, opts?.fetchFn);
    const { conversation, replyMessages } = await handleConfirmAction({
      db: c.env.DB,
      env: c.env,
      conversationId: id,
      tenantId: conv.tenant_id,
      decision: parsed.data.decision,
      overridePayload: parsed.data.overridePayload,
      tms,
    });
    return c.json({ conversation, reply_messages: replyMessages });
  });

  app.post("/api/pincodes/:pincode/check", async (c) => {
    const pincode = c.req.param("pincode").trim();
    if (!/^\d{6}$/.test(pincode)) {
      const res: PincodeCheckResult = {
        pincode,
        valid_format: false,
        serviceable: false,
        message: "Please enter a valid 6-digit Indian PIN code.",
      };
      return c.json(res);
    }
    const tenant = await resolveDefaultTenant(c.env);
    if (!tenant) {
      return c.json({ error: "TMS sandbox key is not configured" }, 503);
    }
    const tms = makeTmsClient(c.env, tenant.apiKey, opts?.fetchFn);
    try {
      const pinRes = await tms.checkPincode(pincode);
      const result: PincodeCheckResult = {
        pincode,
        valid_format: pinRes.valid,
        serviceable: pinRes.serviceable,
        city: pinRes.city,
        state: pinRes.state,
        message: !pinRes.valid
          ? "Invalid PIN code."
          : pinRes.serviceable
            ? "PIN code is serviceable for delivery."
            : "Sorry, this PIN code is not currently serviceable.",
      };
      return c.json(result);
    } catch (err) {
      return c.json({ error: redactPii(err instanceof Error ? err.message : "PIN check failed") }, 502);
    }
  });

  // --- Ops Auth ---
  app.post("/api/ops/login", async (c) => {
    const expectedUser = c.env.OPS_USERNAME || "ops";
    const expectedPass = c.env.OPS_PASSWORD;
    if (!expectedPass) {
      return c.json({ error: "OPS_PASSWORD is not configured on the server" }, 503);
    }
    const raw = await c.req.json().catch(() => null);
    const parsed = loginSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json({ error: "Username and password required" }, 400);
    }
    const userOk = await safeTimingEqual(parsed.data.username, expectedUser);
    const passOk = await safeTimingEqual(parsed.data.password, expectedPass);
    if (!userOk || !passOk) {
      return c.json({ error: "Invalid credentials" }, 401);
    }
    const token = await createOpsSession(c.env.DB, expectedUser);
    const isHttps = c.req.url.startsWith("https://");
    setCookie(c, OPS_COOKIE, token, {
      httpOnly: true,
      sameSite: "Lax",
      secure: isHttps,
      path: "/",
      maxAge: 60 * 60 * 24,
    });
    return c.json({ authenticated: true, username: expectedUser });
  });

  app.post("/api/ops/logout", async (c) => {
    const token = getCookie(c, OPS_COOKIE);
    if (token) {
      await deleteOpsSession(c.env.DB, token);
    }
    deleteCookie(c, OPS_COOKIE, { path: "/" });
    return c.json({ ok: true });
  });

  app.get("/api/ops/me", async (c) => {
    const auth = await isOpsAuthenticated(c, getCookie(c, OPS_COOKIE));
    return c.json(auth);
  });

  // Auth middleware for all remaining /api/ops/* routes
  app.use("/api/ops/*", async (c, next) => {
    const path = c.req.path;
    if (path === "/api/ops/login" || path === "/api/ops/logout" || path === "/api/ops/me") {
      return next();
    }
    const auth = await isOpsAuthenticated(c, getCookie(c, OPS_COOKIE));
    if (!auth.authenticated) {
      return c.json({ error: "Unauthorized" }, 401);
    }
    return next();
  });

  app.get("/api/ops/kpis", async (c) => {
    const tenant = await resolveDefaultTenant(c.env);
    if (!tenant) {
      return c.json({ error: "TMS sandbox key is not configured" }, 503);
    }
    const kpis = await computeOpsKpis(c.env.DB, tenant.tenantId);
    return c.json(kpis);
  });

  app.get("/api/ops/queue", async (c) => {
    const tenant = await resolveDefaultTenant(c.env);
    if (!tenant) {
      return c.json({ items: [] });
    }
    const botPausedParam = c.req.query("bot_paused");
    const items = await listOpsQueue(c.env.DB, tenant.tenantId, {
      status: c.req.query("status") || undefined,
      reason_code: c.req.query("reason_code") || undefined,
      language: c.req.query("language") || undefined,
      brand: c.req.query("brand") || undefined,
      bot_paused:
        botPausedParam === "true" ? true : botPausedParam === "false" ? false : undefined,
      search: c.req.query("search") || undefined,
    });
    return c.json({ items });
  });

  app.get("/api/ops/cases/:id", async (c) => {
    const tenant = await resolveDefaultTenant(c.env);
    if (!tenant) {
      return c.json({ error: "TMS sandbox key is not configured" }, 503);
    }
    const id = c.req.param("id");
    const conv = await getConversationRow(c.env.DB, id, tenant.tenantId);
    if (!conv) {
      return c.json({ error: "Case not found" }, 404);
    }
    const [conversation, timeline, writes] = await Promise.all([
      buildConversationView(c.env.DB, tenant.tenantId, id),
      listTimelineEvents(c.env.DB, tenant.tenantId, conv.shipment_id),
      listTmsWrites(c.env.DB, tenant.tenantId, conv.shipment_id),
    ]);
    const detail: OpsCaseDetailView = { conversation, timeline, writes };
    return c.json(detail);
  });

  app.post("/api/ops/cases/:id/takeover", async (c) => {
    const tenant = await resolveDefaultTenant(c.env);
    if (!tenant) return c.json({ error: "TMS sandbox key is not configured" }, 503);
    const id = c.req.param("id");
    const raw = await c.req.json().catch(() => null);
    const parsed = takeoverSchema.safeParse(raw);
    if (!parsed.success) return c.json({ error: "Invalid takeover payload" }, 400);

    const conv = await getConversationRow(c.env.DB, id, tenant.tenantId);
    if (!conv) return c.json({ error: "Case not found" }, 404);

    await updateConversation(c.env.DB, id, tenant.tenantId, {
      bot_paused: parsed.data.paused ? 1 : 0,
      ...(parsed.data.paused ? { reminder_due_at: null } : {}),
    });
    await appendTimelineEvent(c.env.DB, {
      tenantId: tenant.tenantId,
      shipmentId: conv.shipment_id,
      conversationId: id,
      eventType: parsed.data.paused ? "takeover_started" : "takeover_ended",
      actor: "ops",
      summary: parsed.data.paused
        ? `Human takeover started — bot paused${parsed.data.note ? `: ${parsed.data.note}` : ""}`
        : `Human takeover ended — bot resumed${parsed.data.note ? `: ${parsed.data.note}` : ""}`,
    });

    const conversation = await buildConversationView(c.env.DB, tenant.tenantId, id);
    publishOpsEvent({
      type: "takeover",
      tenantId: tenant.tenantId,
      conversationId: id,
      awb: conv.awb,
      summary: parsed.data.paused ? "Bot paused — human takeover" : "Bot resumed",
    });
    return c.json({ conversation });
  });

  app.post("/api/ops/cases/:id/reply", async (c) => {
    const tenant = await resolveDefaultTenant(c.env);
    if (!tenant) return c.json({ error: "TMS sandbox key is not configured" }, 503);
    const id = c.req.param("id");
    const raw = await c.req.json().catch(() => null);
    const parsed = opsReplySchema.safeParse(raw);
    if (!parsed.success) return c.json({ error: "Message text is required" }, 400);

    const conv = await getConversationRow(c.env.DB, id, tenant.tenantId);
    if (!conv) return c.json({ error: "Case not found" }, 404);

    if (conv.opted_out === 1) {
      return c.json({ error: "Customer has opted out (STOP). Cannot send message." }, 409);
    }

    // Sending a human reply automatically pauses the bot to avoid conflicting responses
    if (conv.bot_paused !== 1) {
      await updateConversation(c.env.DB, id, tenant.tenantId, {
        bot_paused: 1,
        reminder_due_at: null,
      });
      await appendTimelineEvent(c.env.DB, {
        tenantId: tenant.tenantId,
        shipmentId: conv.shipment_id,
        conversationId: id,
        eventType: "takeover_started",
        actor: "ops",
        summary: "Bot automatically paused on human ops reply",
      });
    }

    const lang = conv.manual_language !== "auto" ? conv.manual_language : conv.detected_language;
    await appendMessage(c.env.DB, {
      tenantId: tenant.tenantId,
      conversationId: id,
      sender: "ops",
      text: parsed.data.text,
      language: lang,
    });
    await appendTimelineEvent(c.env.DB, {
      tenantId: tenant.tenantId,
      shipmentId: conv.shipment_id,
      conversationId: id,
      eventType: "ops_reply",
      actor: "ops",
      summary: "Human ops agent sent a reply",
    });

    const conversation = await buildConversationView(c.env.DB, tenant.tenantId, id);
    publishOpsEvent({
      type: "message",
      tenantId: tenant.tenantId,
      conversationId: id,
      awb: conv.awb,
      summary: `Ops reply on ${conv.awb}`,
    });
    return c.json({ conversation });
  });

  app.post("/api/ops/cases/:id/correct-action", async (c) => {
    const tenant = await resolveDefaultTenant(c.env);
    if (!tenant) return c.json({ error: "TMS sandbox key is not configured" }, 503);
    const id = c.req.param("id");
    const raw = await c.req.json().catch(() => null);
    const parsed = correctActionSchema.safeParse(raw);
    if (!parsed.success) return c.json({ error: "Invalid correction payload" }, 400);

    const conv = await getConversationRow(c.env.DB, id, tenant.tenantId);
    if (!conv) return c.json({ error: "Case not found" }, 404);

    const tms = makeTmsClient(c.env, tenant.apiKey, opts?.fetchFn);
    const { action_type, payload, note } = parsed.data;

    // Validate critical rules even for ops corrections
    if (action_type === "reattempt") {
      const dateStr = String(payload.date || "");
      const slot = String(payload.slot || "");
      const dateCheck = validateReattemptDate(dateStr);
      if (!dateCheck.valid) {
        return c.json({ error: dateCheck.reason || "Invalid IST reattempt date" }, 400);
      }
      if (!["morning", "afternoon", "evening"].includes(slot)) {
        return c.json({ error: "Slot must be morning, afternoon, or evening" }, 400);
      }
    } else if (action_type === "address") {
      const pincode = String(payload.pincode || "").trim();
      if (!/^\d{6}$/.test(pincode)) {
        return c.json({ error: "Invalid 6-digit PIN code" }, 400);
      }
      const pinCheck = await tms.checkPincode(pincode);
      if (!pinCheck.valid || !pinCheck.serviceable) {
        return c.json({ error: `PIN ${pincode} is not serviceable` }, 400);
      }
    }

    const result = await persistAndExecuteWrite({
      db: c.env.DB,
      tms,
      tenantId: tenant.tenantId,
      shipmentId: conv.shipment_id,
      awb: conv.awb,
      actionType: action_type as TmsActionType,
      payload: payload as TmsActionPayload,
      logicalKeySeed: `ops-correct:${conv.shipment_id}:${action_type}:${Date.now()}`,
    });

    await appendTimelineEvent(c.env.DB, {
      tenantId: tenant.tenantId,
      shipmentId: conv.shipment_id,
      conversationId: id,
      eventType: result.ok ? "write_confirmed" : "write_failed",
      actor: "ops",
      summary: `Ops correction (${action_type}): ${note}`,
      details: { status: result.status, idempotency_key: result.write.idempotency_key },
    });

    if (result.ok) {
      await updateConversation(c.env.DB, id, tenant.tenantId, {
        state: "resolved",
        pending_action_json: null,
        resolved_at: new Date().toISOString(),
      });
    }

    const [conversation, timeline, writes] = await Promise.all([
      buildConversationView(c.env.DB, tenant.tenantId, id),
      listTimelineEvents(c.env.DB, tenant.tenantId, conv.shipment_id),
      listTmsWrites(c.env.DB, tenant.tenantId, conv.shipment_id),
    ]);
    publishOpsEvent({
      type: "tms_write",
      tenantId: tenant.tenantId,
      conversationId: id,
      awb: conv.awb,
      summary: `Ops correction (${action_type})`,
    });
    return c.json({ ok: result.ok, status: result.status, error: result.error, conversation, timeline, writes });
  });

  app.post("/api/ops/poll-now", async (c) => {
    const tenant = await resolveDefaultTenant(c.env);
    if (!tenant) return c.json({ error: "TMS sandbox key is not configured" }, 503);
    const poll = await pollNdrFeed({
      db: c.env.DB,
      env: c.env,
      tenantId: tenant.tenantId,
      apiKey: tenant.apiKey,
      maxPages: 2,
      fetchFn: opts?.fetchFn,
    });
    const reminders = await sweepReminders({
      db: c.env.DB,
      env: c.env,
      tenantId: tenant.tenantId,
      formatReminder: localizeReminderMessage,
    });
    return c.json({ poll, reminders });
  });

  app.get("/api/ops/brands", async (c) => {
    const brands = await listBrandSettings(c.env.DB);
    return c.json({ brands });
  });

  app.put("/api/ops/brands/:brand", async (c) => {
    const brand = decodeURIComponent(c.req.param("brand")).trim();
    if (!brand) return c.json({ error: "Brand name required" }, 400);
    const raw = await c.req.json().catch(() => null);
    const parsed = brandSettingsSchema.safeParse(raw);
    if (!parsed.success) return c.json({ error: "Invalid brand settings" }, 400);
    const saved = await upsertBrandSettings(c.env.DB, { brand, ...parsed.data });
    return c.json(saved);
  });

  // --- Webhook Ingestion (for TMS / n8n ndr.created automation) ---
  app.post("/api/webhooks/ndr", async (c) => {
    const secret = c.env.WEBHOOK_SECRET?.trim();
    if (secret) {
      const provided = c.req.header("X-Webhook-Secret") || "";
      if (!(await safeTimingEqual(provided, secret))) {
        return c.json({ error: "Invalid webhook signature" }, 401);
      }
    }
    const tenant = await resolveDefaultTenant(c.env);
    if (!tenant) return c.json({ error: "TMS sandbox key is not configured" }, 503);
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body.ndr_id !== "string" || typeof body.awb !== "string") {
      return c.json({ error: "Invalid NDR webhook payload" }, 400);
    }
    const evt = body as unknown as import("@shared/contracts").TmsNdrEvent;
    const { shipment, inserted: isNew } = await upsertShipmentFromTms(c.env.DB, tenant.tenantId, evt);
    if (isNew) {
      await appendTimelineEvent(c.env.DB, {
        tenantId: tenant.tenantId,
        shipmentId: shipment.id,
        eventType: "ndr_ingested",
        actor: "system",
        summary: `Webhook ingested NDR ${evt.ndr_id} for ${evt.awb} (${evt.reason_code})`,
      });
      await appendAuditLog(c.env.DB, {
        tenantId: tenant.tenantId,
        actor: "webhook",
        action: "ndr_ingested",
        targetType: "shipment",
        targetId: shipment.id,
        details: { awb: evt.awb, ndr_id: evt.ndr_id, reason_code: evt.reason_code },
      });
      publishOpsEvent({
        type: "ndr_ingested",
        tenantId: tenant.tenantId,
        awb: evt.awb,
        summary: `New NDR ${evt.awb}`,
      });
    }
    return c.json({ ok: true, deduped: !isNew, shipment_id: shipment.id, awb: evt.awb });
  });

  // --- Secure Expiring Customer Action Links (/address/:token and /pay/:token) ---
  app.post("/api/chat/conversations/:id/action-link", async (c) => {
    const id = c.req.param("id");
    const conv = await getConversationRow(c.env.DB, id);
    if (!conv || conv.channel !== "web") {
      return c.json({ error: "Conversation not found" }, 404);
    }
    const raw = (await c.req.json().catch(() => null)) as { purpose?: string } | null;
    const purpose = raw?.purpose === "payment" ? "payment" : raw?.purpose === "address_correction" ? "address_correction" : null;
    if (!purpose) {
      return c.json({ error: "purpose must be 'address_correction' or 'payment'" }, 400);
    }
    const shipment = await getShipmentById(c.env.DB, conv.tenant_id, conv.shipment_id);
    if (!shipment) return c.json({ error: "Shipment not found" }, 404);

    const { token, expiresAt } = await createActionToken(c.env.DB, {
      tenantId: conv.tenant_id,
      shipmentId: conv.shipment_id,
      conversationId: conv.id,
      awb: conv.awb,
      purpose,
      ttlHours: 24,
    });
    if (purpose === "payment") {
      await createPaymentRecord(c.env.DB, {
        tenantId: conv.tenant_id,
        shipmentId: conv.shipment_id,
        conversationId: conv.id,
        awb: conv.awb,
        amountInr: shipment.cod_amount,
        isSimulated: true,
      });
    }
    await appendTimelineEvent(c.env.DB, {
      tenantId: conv.tenant_id,
      shipmentId: conv.shipment_id,
      conversationId: conv.id,
      eventType: "action_proposed",
      actor: "system",
      summary:
        purpose === "payment"
          ? `Generated expiring simulated payment link for ${conv.awb}`
          : `Generated expiring address correction link for ${conv.awb}`,
    });
    const path = purpose === "payment" ? `/pay/${token}` : `/address/${token}`;
    return c.json({ token, path, purpose, expires_at: expiresAt, is_simulated: purpose === "payment" });
  });

  app.get("/api/action-links/:token", async (c) => {
    const resolved = await resolveActionToken(c.env.DB, c.req.param("token"));
    if (resolved.status !== "ok") {
      const code = resolved.status === "not_found" ? 404 : 410;
      const msg =
        resolved.status === "expired"
          ? "This link has expired. Please request a new link in chat."
          : resolved.status === "used"
            ? "This link has already been used."
            : "Invalid action link.";
      return c.json({ error: msg, reason: resolved.status }, code);
    }
    const { row } = resolved;
    const shipment = await getShipmentById(c.env.DB, row.tenant_id, row.shipment_id);
    if (!shipment) return c.json({ error: "Shipment not found" }, 404);
    return c.json({
      purpose: row.purpose,
      awb: row.awb,
      expires_at: row.expires_at,
      is_simulated: row.purpose === "payment",
      shipment: {
        brand: shipment.brand,
        cod_amount: shipment.cod_amount,
        payment_mode: shipment.payment_mode,
        address_line1: shipment.address_line1,
        address_landmark: shipment.address_landmark,
        address_city: shipment.address_city,
        address_pincode: shipment.address_pincode,
        status: shipment.status,
      },
    });
  });

  app.post("/api/action-links/:token/address", async (c) => {
    const rawToken = c.req.param("token");
    const resolved = await resolveActionToken(c.env.DB, rawToken);
    if (resolved.status !== "ok" || resolved.row.purpose !== "address_correction") {
      return c.json({ error: "Invalid, expired, or used address correction link" }, resolved.status === "not_found" ? 404 : 410);
    }
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    const house = String(body?.house || "").trim();
    const building = String(body?.building || "").trim();
    const street = String(body?.street || "").trim();
    const locality = String(body?.locality || "").trim();
    const landmark = String(body?.landmark || "").trim();
    const city = String(body?.city || "").trim();
    const state = String(body?.state || "").trim();
    const pincode = String(body?.pincode || "").trim();
    const instructions = String(body?.instructions || "").trim();
    const line1 = [house, building, street, locality, instructions ? `Note: ${instructions}` : ""]
      .filter(Boolean)
      .join(", ");

    if (!line1 || !city || !/^\d{6}$/.test(pincode)) {
      return c.json({ error: "House/street address, city, and a valid 6-digit PIN code are required." }, 400);
    }
    const tenantAuth = await getTenantKey(c.env.DB, c.env, resolved.row.tenant_id);
    if (!tenantAuth) return c.json({ error: "TMS credentials unavailable" }, 503);
    const tms = makeTmsClient(c.env, tenantAuth.apiKey, opts?.fetchFn);
    const pinCheck = await tms.checkPincode(pincode);
    if (!pinCheck.valid || !pinCheck.serviceable) {
      return c.json({ error: `PIN ${pincode} is not currently serviceable.` }, 400);
    }

    const writeRes = await persistAndExecuteWrite({
      db: c.env.DB,
      tms,
      tenantId: resolved.row.tenant_id,
      shipmentId: resolved.row.shipment_id,
      awb: resolved.row.awb,
      actionType: "address",
      payload: { line1, landmark: landmark || state || city, city, pincode },
      logicalKeySeed: `link-addr:${resolved.row.shipment_id}:${pincode}`,
    });
    if (writeRes.ok) {
      await markActionTokenUsed(c.env.DB, rawToken);
      await appendAuditLog(c.env.DB, {
        tenantId: resolved.row.tenant_id,
        actor: "customer_link",
        action: "address_updated",
        targetType: "shipment",
        targetId: resolved.row.shipment_id,
        details: { awb: resolved.row.awb, pincode },
      });
      publishOpsEvent({
        type: "address_updated",
        tenantId: resolved.row.tenant_id,
        conversationId: resolved.row.conversation_id,
        awb: resolved.row.awb,
        summary: `Address updated via link (PIN ${pincode})`,
      });
    }
    return c.json({ ok: writeRes.ok, status: writeRes.status, error: writeRes.error, awb: resolved.row.awb });
  });

  app.post("/api/action-links/:token/pay", async (c) => {
    const rawToken = c.req.param("token");
    const resolved = await resolveActionToken(c.env.DB, rawToken);
    if (resolved.status !== "ok" || resolved.row.purpose !== "payment") {
      return c.json({ error: "Invalid, expired, or used payment link" }, resolved.status === "not_found" ? 404 : 410);
    }
    const body = (await c.req.json().catch(() => null)) as { outcome?: string } | null;
    const outcome = body?.outcome;
    if (outcome !== "success" && outcome !== "failed" && outcome !== "pending") {
      return c.json({ error: "outcome must be 'success', 'failed', or 'pending'" }, 400);
    }

    if (outcome === "pending") {
      return c.json({ ok: true, payment_status: "pending", is_simulated: true, message: "Payment remains pending; order stays COD until verified." });
    }
    if (outcome === "failed") {
      await updatePaymentRecordStatus(c.env.DB, resolved.row.tenant_id, resolved.row.shipment_id, "failed");
      await appendTimelineEvent(c.env.DB, {
        tenantId: resolved.row.tenant_id,
        shipmentId: resolved.row.shipment_id,
        conversationId: resolved.row.conversation_id,
        eventType: "write_failed",
        actor: "system",
        summary: "Simulated prepaid payment failed — order remains COD",
      });
      publishOpsEvent({ type: "payment", tenantId: resolved.row.tenant_id, conversationId: resolved.row.conversation_id, awb: resolved.row.awb, summary: "Simulated payment failed" });
      return c.json({ ok: false, payment_status: "failed", is_simulated: true, message: "Simulated payment failed. Order remains COD." });
    }

    // Verified simulated payment -> update payment_records & call TMS payment-mode
    const extRef = `SIMPAY-${Date.now()}`;
    await updatePaymentRecordStatus(c.env.DB, resolved.row.tenant_id, resolved.row.shipment_id, "verified", extRef);
    const tenantAuth = await getTenantKey(c.env.DB, c.env, resolved.row.tenant_id);
    if (!tenantAuth) return c.json({ error: "TMS credentials unavailable" }, 503);
    const tms = makeTmsClient(c.env, tenantAuth.apiKey, opts?.fetchFn);
    const writeRes = await persistAndExecuteWrite({
      db: c.env.DB,
      tms,
      tenantId: resolved.row.tenant_id,
      shipmentId: resolved.row.shipment_id,
      awb: resolved.row.awb,
      actionType: "payment_mode",
      payload: { mode: "prepaid" },
      logicalKeySeed: `link-pay:${resolved.row.shipment_id}`,
    });
    if (writeRes.ok) {
      await markActionTokenUsed(c.env.DB, rawToken);
      await appendAuditLog(c.env.DB, {
        tenantId: resolved.row.tenant_id,
        actor: "customer_link",
        action: "simulated_payment_verified",
        targetType: "shipment",
        targetId: resolved.row.shipment_id,
        details: { awb: resolved.row.awb, external_ref: extRef, is_simulated: true },
      });
      publishOpsEvent({ type: "payment", tenantId: resolved.row.tenant_id, conversationId: resolved.row.conversation_id, awb: resolved.row.awb, summary: "Simulated payment verified" });
    }
    return c.json({
      ok: writeRes.ok,
      payment_status: "verified",
      tms_status: writeRes.status,
      external_ref: extRef,
      is_simulated: true,
      error: writeRes.error,
    });
  });

  // --- Ops Real-Time SSE, Analytics, Reconciliation, Audit Logs, Adapters ---
  app.get("/api/ops/stream", async (c) => {
    const encoder = new TextEncoder();
    let cleanup = () => {};
    const stream = new ReadableStream({
      start(controller) {
        const send = (data: unknown) => {
          try {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(data)}\n\n`));
          } catch {
            cleanup();
          }
        };
        send({ type: "connected", at: new Date().toISOString() });
        const unsub = subscribeOpsEvents((ev) => send(ev));
        const hb = setInterval(() => send({ type: "heartbeat", at: new Date().toISOString() }), 25_000);
        cleanup = () => {
          unsub();
          clearInterval(hb);
        };
      },
      cancel() {
        cleanup();
      },
    });
    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      },
    });
  });

  app.get("/api/ops/analytics", async (c) => {
    const tenant = await resolveDefaultTenant(c.env);
    if (!tenant) return c.json({ error: "TMS sandbox key is not configured" }, 503);
    const kpis = await computeOpsKpis(c.env.DB, tenant.tenantId);
    const counts = await c.env.DB.prepare(
      `SELECT
         COUNT(*) AS total_convs,
         SUM(CASE WHEN bot_paused = 1 THEN 1 ELSE 0 END) AS human_handled,
         SUM(CASE WHEN bot_paused = 0 THEN 1 ELSE 0 END) AS ai_handled,
         SUM(CASE WHEN EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = conversations.id AND m.sender = 'customer') THEN 1 ELSE 0 END) AS responded
       FROM conversations WHERE tenant_id = ?`
    )
      .bind(tenant.tenantId)
      .first<{ total_convs: number; human_handled: number; ai_handled: number; responded: number }>();
    const totalConvs = Number(counts?.total_convs ?? 0);
    const responded = Number(counts?.responded ?? 0);
    const rtoMinInr = 150;
    const rtoMaxInr = 200;
    return c.json({
      ...kpis,
      total_conversations: totalConvs,
      responded_count: responded,
      response_rate_pct: totalConvs > 0 ? Number(((responded / totalConvs) * 100).toFixed(1)) : 0,
      ai_handled_count: Number(counts?.ai_handled ?? 0),
      human_handled_count: Number(counts?.human_handled ?? 0),
      estimated_rto_savings_min_inr: kpis.rescued_count * rtoMinInr,
      estimated_rto_savings_max_inr: kpis.rescued_count * rtoMaxInr,
      savings_note:
        "Estimated only (₹150–₹200 two-way freight per confirmed rescue action). Actual financial savings require verified final delivery from TMS.",
    });
  });

  app.get("/api/ops/audit-logs", async (c) => {
    const tenant = await resolveDefaultTenant(c.env);
    if (!tenant) return c.json({ logs: [] });
    const logs = await listAuditLogs(c.env.DB, tenant.tenantId, 100);
    return c.json({ logs });
  });

  app.get("/api/ops/adapters", async (c) => {
    return c.json({
      ...getAdapterStatus(c.env),
      eval_enabled: isEvalEnabled(c.env),
      gemini_configured: Boolean(c.env.GEMINI_API_KEY?.trim()),
      webhook_secret_configured: Boolean(c.env.WEBHOOK_SECRET?.trim()),
      payment_mode: "sandbox_simulation",
    });
  });

  app.post("/api/ops/cases/:id/reconcile", async (c) => {
    const tenant = await resolveDefaultTenant(c.env);
    if (!tenant) return c.json({ error: "TMS sandbox key is not configured" }, 503);
    const id = c.req.param("id");
    const conv = await getConversationRow(c.env.DB, id, tenant.tenantId);
    if (!conv) return c.json({ error: "Case not found" }, 404);
    const tms = makeTmsClient(c.env, tenant.apiKey, opts?.fetchFn);
    const result = await reconcileShipmentWrites({
      db: c.env.DB,
      tms,
      tenantId: tenant.tenantId,
      shipmentId: conv.shipment_id,
      conversationId: id,
      awb: conv.awb,
    });
    await appendAuditLog(c.env.DB, {
      tenantId: tenant.tenantId,
      actor: "ops",
      action: "tms_reconciled",
      targetType: "shipment",
      targetId: conv.shipment_id,
      details: { checked: result.checked, confirmed_from_tms: result.confirmed_from_tms },
    });
    publishOpsEvent({ type: "tms_write", tenantId: tenant.tenantId, conversationId: id, awb: conv.awb, summary: "Reconciled TMS write status" });
    const [conversation, timeline, writes] = await Promise.all([
      buildConversationView(c.env.DB, tenant.tenantId, id),
      listTimelineEvents(c.env.DB, tenant.tenantId, conv.shipment_id),
      listTmsWrites(c.env.DB, tenant.tenantId, conv.shipment_id),
    ]);
    return c.json({ result, conversation, timeline, writes });
  });

  // Static asset fallback when deployed on Workers Static Assets
  app.all("*", async (c) => {
    if (c.env.ASSETS) {
      return c.env.ASSETS.fetch(c.req.raw);
    }
    return c.json({ error: "Not found" }, 404);
  });

  return app;
}

const app = createApp();

export default {
  fetch: app.fetch,
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(
      runScheduledTick(env, { formatReminder: localizeReminderMessage }).catch((err) => {
        console.error(JSON.stringify({ level: "error", job: "scheduled", msg: redactPii(String(err)) }));
      })
    );
  },
} satisfies ExportedHandler<Env>;

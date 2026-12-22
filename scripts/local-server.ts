// Local Node 24 runner for Dellivery NDR Rescue.
// Runs the EXACT same Hono Worker app (createApp) with Node's built-in node:sqlite
// D1-compatible wrapper and serves the built Vite frontend (dist/), so the full app
// works locally even on machines where Windows Application Control blocks workerd.exe.

import http from "node:http";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createApp } from "../src/worker/index";
import type { Env } from "../src/worker/env";
import { runScheduledTick } from "../src/worker/jobs/poller";
import { localizeReminderMessage } from "../src/worker/agent/language";

function loadDevVars(filePath: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(filePath)) return out;
  for (const rawLine of readFileSync(filePath, "utf8").replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const k = line.slice(0, eq).trim();
    const v = line.slice(eq + 1).trim();
    out[k] = v;
  }
  return out;
}

function createPersistentD1(dbPath: string): D1Database {
  mkdirSync(resolve(dbPath, ".."), { recursive: true });
  const sqlite = new DatabaseSync(dbPath);
  const schema1 = readFileSync(resolve(process.cwd(), "migrations/0001_init.sql"), "utf8");
  sqlite.exec(schema1);
  const mig2Path = resolve(process.cwd(), "migrations/0002_spec_extensions.sql");
  if (existsSync(mig2Path)) {
    sqlite.exec(readFileSync(mig2Path, "utf8"));
  }

  const normalizeArgs = (args: unknown[]): (string | number | bigint | Uint8Array | null)[] =>
    args.map((a) => {
      if (a === undefined || a === null) return null;
      if (typeof a === "boolean") return a ? 1 : 0;
      if (typeof a === "string" || typeof a === "number" || typeof a === "bigint") return a;
      if (a instanceof Uint8Array) return a;
      return String(a);
    });

  const makeStmt = (query: string, params: unknown[] = []) => {
    const stmt: Record<string, unknown> = {
      bind(...values: unknown[]) {
        return makeStmt(query, values);
      },
      async first(col?: string) {
        const row = sqlite.prepare(query).get(...normalizeArgs(params)) as Record<string, unknown> | undefined;
        if (!row) return null;
        return col ? (row[col] ?? null) : row;
      },
      async all() {
        const results = sqlite.prepare(query).all(...normalizeArgs(params)) as Record<string, unknown>[];
        return { results, success: true, meta: { duration: 0, changes: 0, last_row_id: 0, rows_read: results.length, rows_written: 0 } };
      },
      async run() {
        const info = sqlite.prepare(query).run(...normalizeArgs(params));
        return {
          results: [],
          success: true,
          meta: {
            duration: 0,
            changes: Number(info.changes ?? 0),
            last_row_id: Number(info.lastInsertRowid ?? 0),
            rows_read: 0,
            rows_written: Number(info.changes ?? 0),
          },
        };
      },
      async raw() {
        const rows = sqlite.prepare(query).all(...normalizeArgs(params)) as Record<string, unknown>[];
        return rows.map((r) => Object.values(r));
      },
    };
    return stmt;
  };

  return {
    prepare(query: string) {
      return makeStmt(query) as unknown as D1PreparedStatement;
    },
    async batch(statements: D1PreparedStatement[]) {
      const results = [];
      for (const s of statements) {
        results.push(await s.all());
      }
      return results;
    },
    async exec(query: string) {
      sqlite.exec(query);
      return { count: 1, duration: 0 };
    },
    async dump() {
      return new ArrayBuffer(0);
    },
  } as unknown as D1Database;
}

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

const devVars = loadDevVars(resolve(process.cwd(), ".dev.vars"));
const dbPath = resolve(process.cwd(), "data/local-dev.sqlite");
const distDir = resolve(process.cwd(), "dist");
const port = Number(process.env.PORT || devVars.PORT || 8787);

const env: Env = {
  DB: createPersistentD1(dbPath),
  TMS_BASE_URL: process.env.TMS_BASE_URL || devVars.TMS_BASE_URL || "https://d2fx6o52qv8n2b.cloudfront.net",
  TMS_API_KEY: process.env.TMS_API_KEY ?? devVars.TMS_API_KEY ?? "",
  TMS_TENANT_ID: process.env.TMS_TENANT_ID ?? devVars.TMS_TENANT_ID ?? "",
  EVAL_ENABLED: process.env.EVAL_ENABLED ?? devVars.EVAL_ENABLED ?? "false",
  ENABLE_EVAL_ENDPOINTS: process.env.ENABLE_EVAL_ENDPOINTS ?? devVars.ENABLE_EVAL_ENDPOINTS ?? "",
  WEBHOOK_SECRET: process.env.WEBHOOK_SECRET ?? devVars.WEBHOOK_SECRET ?? "",
  TELEGRAM_BOT_TOKEN: process.env.TELEGRAM_BOT_TOKEN ?? devVars.TELEGRAM_BOT_TOKEN ?? "",
  TWILIO_ACCOUNT_SID: process.env.TWILIO_ACCOUNT_SID ?? devVars.TWILIO_ACCOUNT_SID ?? "",
  TWILIO_AUTH_TOKEN: process.env.TWILIO_AUTH_TOKEN ?? devVars.TWILIO_AUTH_TOKEN ?? "",
  TWILIO_WHATSAPP_FROM: process.env.TWILIO_WHATSAPP_FROM ?? devVars.TWILIO_WHATSAPP_FROM ?? "",
  OPS_USERNAME: process.env.OPS_USERNAME ?? devVars.OPS_USERNAME ?? "ops",
  OPS_PASSWORD: process.env.OPS_PASSWORD ?? devVars.OPS_PASSWORD ?? "",
  SESSION_SECRET: process.env.SESSION_SECRET ?? devVars.SESSION_SECRET ?? "",
  GEMINI_API_KEY: process.env.GEMINI_API_KEY ?? devVars.GEMINI_API_KEY ?? "",
  REMINDER_DELAY_MINUTES: process.env.REMINDER_DELAY_MINUTES ?? devVars.REMINDER_DELAY_MINUTES ?? "15",
  ESCALATION_AFTER_REMINDER_MINUTES:
    process.env.ESCALATION_AFTER_REMINDER_MINUTES ?? devVars.ESCALATION_AFTER_REMINDER_MINUTES ?? "30",
  ALLOWED_ORIGIN: process.env.ALLOWED_ORIGIN ?? devVars.ALLOWED_ORIGIN ?? `http://localhost:${port}`,
};

const app = createApp();

const server = http.createServer(async (req, res) => {
  try {
    const urlStr = `http://${req.headers.host || `127.0.0.1:${port}`}${req.url || "/"}`;
    const url = new URL(urlStr);

    // Serve built SPA static files directly for non-/api paths
    if (!url.pathname.startsWith("/api/")) {
      const candidate = join(distDir, url.pathname === "/" ? "index.html" : url.pathname);
      const isFile = existsSync(candidate) && statSync(candidate).isFile();
      const targetFile = isFile ? candidate : join(distDir, "index.html");
      if (existsSync(targetFile)) {
        const mime = MIME_TYPES[extname(targetFile)] || "application/octet-stream";
        res.writeHead(200, { "Content-Type": mime });
        res.end(readFileSync(targetFile));
        return;
      }
    }

    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const body = chunks.length > 0 && req.method !== "GET" && req.method !== "HEAD"
      ? Buffer.concat(chunks)
      : undefined;

    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined) continue;
      if (Array.isArray(v)) {
        for (const item of v) headers.append(k, item);
      } else {
        headers.set(k, v);
      }
    }

    const request = new Request(urlStr, {
      method: req.method,
      headers,
      body,
    });

    const response = await app.fetch(request, env);
    res.statusCode = response.status;
    response.headers.forEach((value, key) => {
      res.setHeader(key, value);
    });
    const setCookies = response.headers.getSetCookie?.() || [];
    if (setCookies.length > 0) {
      res.setHeader("set-cookie", setCookies);
    }
    const arrayBuf = await response.arrayBuffer();
    res.end(Buffer.from(arrayBuf));
  } catch (err) {
    console.error("Local server error:", err instanceof Error ? err.message : String(err));
    res.statusCode = 500;
    res.end(JSON.stringify({ error: "Internal server error" }));
  }
});

server.listen(port, "127.0.0.1", () => {
  console.log(`Dellivery NDR Rescue local server listening at http://127.0.0.1:${port}`);
  console.log(`TMS configured: ${Boolean(env.TMS_API_KEY)}, EVAL_ENABLED: ${env.EVAL_ENABLED}, DB: ${dbPath}`);
  // Optional background reminder/poll tick every 2 minutes matching wrangler.jsonc cron
  if (process.env.ENABLE_LOCAL_CRON !== "false" && env.TMS_API_KEY) {
    const timer = setInterval(() => {
      void runScheduledTick(env, { formatReminder: localizeReminderMessage }).catch((err) => {
        console.error("Local cron tick failed:", err instanceof Error ? err.message : String(err));
      });
    }, 120_000);
    timer.unref();
  }
});

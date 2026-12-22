// Dellivery TMS REST client with D1/in-memory 30 req/min rate limiting,
// Retry-After handling, bounded exponential backoff + jitter, and redacted errors.

import type {
  TmsActionType,
  TmsNdrPageResponse,
  TmsPincodeResponse,
} from "../../../shared/contracts";
import { redactPii, sha256Hex } from "../db/crypto";

export const DEFAULT_TMS_BASE_URL = "https://d2fx6o52qv8n2b.cloudfront.net";
const RATE_WINDOW_MS = 60_000;
const DEFAULT_MAX_RPM = 30;

export interface TmsShipmentDetail {
  address: {
    line1: string;
    landmark?: string;
    city: string;
    pincode: string;
  };
  awb: string;
  brand: string;
  cod_amount: number;
  next_attempt: string | null;
  opted_out: boolean;
  payment_mode: string;
  status: string;
  timeline: Array<Record<string, unknown>>;
}

export interface TmsActionResponse {
  status: number;
  body: Record<string, unknown>;
}

export class TmsClientError extends Error {
  readonly status: number | null;
  readonly code: string;
  readonly retryable: boolean;
  readonly retryAfterMs: number | null;

  constructor(
    message: string,
    opts: {
      status?: number | null;
      code?: string;
      retryable?: boolean;
      retryAfterMs?: number | null;
    } = {},
  ) {
    super(redactPii(message));
    this.name = "TmsClientError";
    this.status = opts.status ?? null;
    this.code = opts.code ?? "TMS_ERROR";
    this.retryable = opts.retryable ?? false;
    this.retryAfterMs = opts.retryAfterMs ?? null;
  }
}

export interface TmsClientOptions {
  baseUrl?: string;
  apiKey: string;
  db?: D1Database | null;
  fetchFn?: typeof fetch;
  sleepFn?: (ms: number) => Promise<void>;
  nowFn?: () => number;
  maxRequestsPerMinute?: number;
  maxRetries?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  timeoutMs?: number;
}

interface RateLimitBucket {
  windowStartMs: number;
  count: number;
  blockedUntilMs: number;
}

// Fallback sliding-window limiter used when db is null (e.g. isolated unit tests).
const memoryRateLimits = new Map<string, RateLimitBucket>();

export function clearInMemoryRateLimits(): void {
  memoryRateLimits.clear();
}

export function getActionEndpoint(awb: string, actionType: TmsActionType): string {
  const encodedAwb = encodeURIComponent(awb);
  switch (actionType) {
    case "reattempt":
      return `/v1/shipments/${encodedAwb}/reattempt`;
    case "address":
      return `/v1/shipments/${encodedAwb}/address`;
    case "payment_mode":
      return `/v1/shipments/${encodedAwb}/payment-mode`;
    case "rto":
      return `/v1/shipments/${encodedAwb}/rto`;
    case "opt_out":
      return `/v1/shipments/${encodedAwb}/opt-out`;
  }
}

export function parseRetryAfterMs(headerValue: string | null, nowMs: number): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (!trimmed) return null;

  const asNum = Number(trimmed);
  if (Number.isFinite(asNum) && asNum >= 0) {
    return Math.ceil(asNum * 1000);
  }

  const asDate = Date.parse(trimmed);
  if (Number.isFinite(asDate)) {
    return Math.max(0, asDate - nowMs);
  }
  return null;
}

function defaultSleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function safeParseJsonObject(raw: string): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return { value: parsed };
  } catch {
    return { raw: redactPii(raw).slice(0, 300) };
  }
}

export class TmsClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly db: D1Database | null;
  private readonly fetchFn: typeof fetch;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly nowFn: () => number;
  private readonly maxRequestsPerMinute: number;
  private readonly maxRetries: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly timeoutMs: number;
  private keyHashPromise: Promise<string> | null = null;

  constructor(options: TmsClientOptions) {
    this.baseUrl = (options.baseUrl || DEFAULT_TMS_BASE_URL).replace(/\/+$/, "");
    this.apiKey = options.apiKey;
    this.db = options.db ?? null;
    this.fetchFn = options.fetchFn ?? ((input, init) => fetch(input, init));
    this.sleepFn = options.sleepFn ?? defaultSleep;
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.maxRequestsPerMinute = options.maxRequestsPerMinute ?? DEFAULT_MAX_RPM;
    this.maxRetries = options.maxRetries ?? 3;
    this.baseBackoffMs = options.baseBackoffMs ?? 250;
    this.maxBackoffMs = options.maxBackoffMs ?? 4000;
    this.timeoutMs = options.timeoutMs ?? 10_000;
  }

  private getKeyHash(): Promise<string> {
    if (!this.keyHashPromise) {
      this.keyHashPromise = sha256Hex(this.apiKey);
    }
    return this.keyHashPromise;
  }

  private computeBackoffMs(attempt: number): number {
    const exp = Math.min(this.maxBackoffMs, this.baseBackoffMs * 2 ** attempt);
    const jitter = Math.floor(Math.random() * Math.max(1, exp * 0.25));
    return Math.min(this.maxBackoffMs, exp + jitter);
  }

  private async acquireRateLimitSlot(): Promise<void> {
    const keyHash = await this.getKeyHash();
    const now = this.nowFn();

    if (!this.db) {
      let bucket = memoryRateLimits.get(keyHash);
      if (!bucket) {
        bucket = { windowStartMs: now, count: 0, blockedUntilMs: 0 };
        memoryRateLimits.set(keyHash, bucket);
      }

      if (bucket.blockedUntilMs > now) {
        await this.sleepFn(bucket.blockedUntilMs - now);
        bucket.blockedUntilMs = 0;
      }

      const afterBlock = this.nowFn();
      if (afterBlock - bucket.windowStartMs >= RATE_WINDOW_MS) {
        bucket.windowStartMs = afterBlock;
        bucket.count = 1;
        return;
      }

      if (bucket.count >= this.maxRequestsPerMinute) {
        const waitMs = Math.max(1, bucket.windowStartMs + RATE_WINDOW_MS - afterBlock);
        const nextWindowStart = bucket.windowStartMs + RATE_WINDOW_MS;
        await this.sleepFn(waitMs);
        bucket.windowStartMs = Math.max(this.nowFn(), nextWindowStart);
        bucket.count = 1;
        return;
      }

      bucket.count += 1;
      return;
    }

    // D1-backed rate limiter (shared across isolates).
    const row = await this.db
      .prepare(
        `SELECT key_hash, window_start_ms, request_count, blocked_until_ms
         FROM rate_limits WHERE key_hash = ? LIMIT 1`,
      )
      .bind(keyHash)
      .first<{
        key_hash: string;
        window_start_ms: number;
        request_count: number;
        blocked_until_ms: number;
      }>();

    if (!row) {
      await this.db
        .prepare(
          `INSERT INTO rate_limits (key_hash, window_start_ms, request_count, blocked_until_ms)
           VALUES (?, ?, 1, 0)
           ON CONFLICT(key_hash) DO UPDATE SET
             window_start_ms = CASE WHEN ? - rate_limits.window_start_ms >= ? THEN ? ELSE rate_limits.window_start_ms END,
             request_count = CASE WHEN ? - rate_limits.window_start_ms >= ? THEN 1 ELSE rate_limits.request_count + 1 END`,
        )
        .bind(keyHash, now, now, RATE_WINDOW_MS, now, now, RATE_WINDOW_MS)
        .run();
      return;
    }

    if (row.blocked_until_ms > now) {
      await this.sleepFn(row.blocked_until_ms - now);
      await this.db
        .prepare(`UPDATE rate_limits SET blocked_until_ms = 0 WHERE key_hash = ?`)
        .bind(keyHash)
        .run();
    }

    const afterBlock = this.nowFn();
    if (afterBlock - row.window_start_ms >= RATE_WINDOW_MS) {
      await this.db
        .prepare(
          `UPDATE rate_limits SET window_start_ms = ?, request_count = 1, blocked_until_ms = 0 WHERE key_hash = ?`,
        )
        .bind(afterBlock, keyHash)
        .run();
      return;
    }

    if (row.request_count >= this.maxRequestsPerMinute) {
      const nextWindowStart = row.window_start_ms + RATE_WINDOW_MS;
      const waitMs = Math.max(1, nextWindowStart - afterBlock);
      await this.sleepFn(waitMs);
      const resetAt = Math.max(this.nowFn(), nextWindowStart);
      await this.db
        .prepare(
          `UPDATE rate_limits SET window_start_ms = ?, request_count = 1, blocked_until_ms = 0 WHERE key_hash = ?`,
        )
        .bind(resetAt, keyHash)
        .run();
      return;
    }

    await this.db
      .prepare(`UPDATE rate_limits SET request_count = request_count + 1 WHERE key_hash = ?`)
      .bind(keyHash)
      .run();
  }

  private async markRateLimited(retryAfterMs: number): Promise<void> {
    const keyHash = await this.getKeyHash();
    const blockedUntil = this.nowFn() + Math.max(0, retryAfterMs);

    if (!this.db) {
      const existing = memoryRateLimits.get(keyHash);
      if (existing) {
        existing.blockedUntilMs = Math.max(existing.blockedUntilMs, blockedUntil);
      } else {
        memoryRateLimits.set(keyHash, {
          windowStartMs: this.nowFn(),
          count: 0,
          blockedUntilMs: blockedUntil,
        });
      }
      return;
    }

    await this.db
      .prepare(
        `INSERT INTO rate_limits (key_hash, window_start_ms, request_count, blocked_until_ms)
         VALUES (?, ?, 0, ?)
         ON CONFLICT(key_hash) DO UPDATE SET
           blocked_until_ms = CASE WHEN excluded.blocked_until_ms > rate_limits.blocked_until_ms
             THEN excluded.blocked_until_ms ELSE rate_limits.blocked_until_ms END`,
      )
      .bind(keyHash, this.nowFn(), blockedUntil)
      .run();
  }

  private async request(
    method: "GET" | "POST",
    path: string,
    opts?: {
      rawBody?: string;
      idempotencyKey?: string;
    },
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const url = `${this.baseUrl}${path.startsWith("/") ? path : `/${path}`}`;
    const headers: Record<string, string> = {
      Accept: "application/json",
      Authorization: `Bearer ${this.apiKey}`,
    };
    if (method === "POST") {
      headers["Content-Type"] = "application/json";
    }
    if (opts?.idempotencyKey) {
      headers["Idempotency-Key"] = opts.idempotencyKey;
    }

    let lastError: TmsClientError | null = null;

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      await this.acquireRateLimitSlot();

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), this.timeoutMs);
      let res: Response;

      try {
        res = await this.fetchFn(url, {
          method,
          headers,
          body: opts?.rawBody,
          signal: controller.signal,
        });
      } catch (err) {
        clearTimeout(timeoutId);
        const isTimeout = err instanceof Error && err.name === "AbortError";
        const msg = err instanceof Error ? err.message : String(err);
        lastError = new TmsClientError(
          `TMS ${method} ${path} ${isTimeout ? "timed out" : "network error"}: ${msg}`,
          {
            status: null,
            code: isTimeout ? "TIMEOUT" : "NETWORK_ERROR",
            retryable: true,
          },
        );
        if (attempt < this.maxRetries) {
          await this.sleepFn(this.computeBackoffMs(attempt));
          continue;
        }
        throw lastError;
      } finally {
        clearTimeout(timeoutId);
      }

      const rawText = await res.text().catch(() => "");
      const parsedBody = safeParseJsonObject(rawText);

      if (res.ok) {
        return { status: res.status, body: parsedBody };
      }

      const detail =
        typeof parsedBody.error === "string"
          ? parsedBody.error
          : typeof parsedBody.message === "string"
            ? parsedBody.message
            : rawText.slice(0, 200);

      if (res.status === 429) {
        const retryAfterMs = parseRetryAfterMs(res.headers.get("Retry-After"), this.nowFn());
        const waitMs = retryAfterMs ?? this.computeBackoffMs(attempt);
        lastError = new TmsClientError(
          `TMS ${method} ${path} rate limited (429)${detail ? `: ${detail}` : ""}`,
          {
            status: 429,
            code: "RATE_LIMITED",
            retryable: true,
            retryAfterMs: waitMs,
          },
        );
        if (attempt < this.maxRetries) {
          await this.sleepFn(waitMs);
          continue;
        }
        await this.markRateLimited(waitMs);
        throw lastError;
      }

      if (res.status >= 500 && res.status <= 599) {
        lastError = new TmsClientError(
          `TMS ${method} ${path} server error (${res.status})${detail ? `: ${detail}` : ""}`,
          {
            status: res.status,
            code: "SERVER_ERROR",
            retryable: true,
          },
        );
        if (attempt < this.maxRetries) {
          await this.sleepFn(this.computeBackoffMs(attempt));
          continue;
        }
        throw lastError;
      }

      // 4xx permanent error (do NOT retry).
      throw new TmsClientError(
        `TMS ${method} ${path} rejected (${res.status})${detail ? `: ${detail}` : ""}`,
        {
          status: res.status,
          code: "CLIENT_ERROR",
          retryable: false,
        },
      );
    }

    throw (
      lastError ??
      new TmsClientError(`TMS ${method} ${path} failed after retries`, {
        code: "RETRY_EXHAUSTED",
        retryable: true,
      })
    );
  }

  async listOpenNdrs(params?: {
    status?: string;
    page?: number;
    perPage?: number;
  }): Promise<TmsNdrPageResponse> {
    const status = params?.status ?? "open";
    const page = params?.page ?? 1;
    const perPage = params?.perPage ?? 50;
    const qs = new URLSearchParams({
      status,
      page: String(page),
      per_page: String(perPage),
    });
    const res = await this.request("GET", `/v1/ndr?${qs.toString()}`);
    return res.body as unknown as TmsNdrPageResponse;
  }

  async listNdrsByAwb(awb: string): Promise<TmsNdrPageResponse> {
    const qs = new URLSearchParams({ awb });
    const res = await this.request("GET", `/v1/ndr?${qs.toString()}`);
    return res.body as unknown as TmsNdrPageResponse;
  }

  async getShipment(awb: string): Promise<TmsShipmentDetail> {
    const res = await this.request("GET", `/v1/shipments/${encodeURIComponent(awb)}`);
    return res.body as unknown as TmsShipmentDetail;
  }

  async checkPincode(pincode: string): Promise<TmsPincodeResponse> {
    const res = await this.request("GET", `/v1/pincodes/${encodeURIComponent(pincode)}`);
    return res.body as unknown as TmsPincodeResponse;
  }

  async executeAction(
    awb: string,
    actionType: TmsActionType,
    payload: Record<string, unknown> | string,
    idempotencyKey: string,
  ): Promise<TmsActionResponse> {
    const endpoint = getActionEndpoint(awb, actionType);
    const rawBody = typeof payload === "string" ? payload : JSON.stringify(payload);
    return this.request("POST", endpoint, { rawBody, idempotencyKey });
  }
}

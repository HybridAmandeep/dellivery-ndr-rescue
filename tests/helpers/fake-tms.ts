import type { TmsNdrEvent, TmsPincodeResponse } from "../../shared/contracts";

export interface RecordedTmsWrite {
  awb: string;
  action: "reattempt" | "address" | "payment-mode" | "rto" | "opt-out";
  idempotencyKey: string;
  payload: Record<string, unknown>;
  recordedAt: string;
}

export interface RecordedTmsRequest {
  method: string;
  path: string;
  search: string;
  idempotencyKey: string | null;
  body: string | null;
  timestampMs: number;
}

export interface FakeTmsOptions {
  baseUrl?: string;
  validApiKey?: string;
  ndrEvents?: TmsNdrEvent[];
  pincodes?: Record<string, TmsPincodeResponse>;
  /** Number of 429 responses to inject before succeeding. */
  fail429Count?: number;
  retryAfterHeader?: string;
  /** Number of transient 500 responses to inject before succeeding. */
  fail500Count?: number;
  /** Number of POST writes to execute server-side and then drop the response with a network error. */
  lostWriteResponseCount?: number;
  /** If true, next POST returns 400 permanent validation error. */
  permanent400Message?: string | null;
  /** Enforce sliding window 30/min on the fake server itself (off by default). */
  enforceServerRateLimit?: boolean;
}

const DEFAULT_PINCODES: Record<string, TmsPincodeResponse> = {
  "560038": {
    pincode: "560038",
    valid: true,
    serviceable: true,
    city: "Bengaluru",
    state: "Karnataka",
  },
  "110001": {
    pincode: "110001",
    valid: true,
    serviceable: true,
    city: "New Delhi",
    state: "Delhi",
  },
  "400001": {
    pincode: "400001",
    valid: true,
    serviceable: true,
    city: "Mumbai",
    state: "Maharashtra",
  },
  "600001": {
    pincode: "600001",
    valid: true,
    serviceable: true,
    city: "Chennai",
    state: "Tamil Nadu",
  },
  "999999": {
    pincode: "999999",
    valid: true,
    serviceable: false,
    reason: "Out of delivery zone",
  },
  "12345": {
    pincode: "12345",
    valid: false,
    serviceable: false,
    reason: "PIN code must be 6 digits",
  },
};

export function makeSampleNdrEvent(overrides: Partial<TmsNdrEvent> = {}): TmsNdrEvent {
  return {
    ndr_id: overrides.ndr_id ?? "NDR-1001",
    awb: overrides.awb ?? "DLV100000001",
    brand: overrides.brand ?? "Kora Essentials",
    reason_code: overrides.reason_code ?? "CUSTOMER_NOT_REACHABLE",
    courier_remark: overrides.courier_remark ?? "Customer phone switched off",
    attempt_no: overrides.attempt_no ?? 1,
    attempted_at: overrides.attempted_at ?? "2026-12-21T08:00:00Z",
    payment_mode: overrides.payment_mode ?? "COD",
    cod_amount: overrides.cod_amount ?? 1299,
    customer: overrides.customer ?? {
      name: "Test Customer",
      phone: "9876543210",
      preferred_language: null,
    },
    address: overrides.address ?? {
      line1: "42 Sample Road, Sector 18",
      landmark: "Near Metro Gate",
      city: "Bengaluru",
      pincode: "560038",
    },
    items: overrides.items ?? [{ sku: "SKU-1", name: "Cotton Kurta", qty: 1 }],
  };
}

export class FakeTmsServer {
  public readonly baseUrl: string;
  public readonly validApiKey?: string;
  public ndrEvents: TmsNdrEvent[];
  public pincodes: Record<string, TmsPincodeResponse>;
  public fail429Count: number;
  public retryAfterHeader: string;
  public fail500Count: number;
  public lostWriteResponseCount: number;
  public permanent400Message: string | null;
  public enforceServerRateLimit: boolean;

  public readonly requests: RecordedTmsRequest[] = [];
  public readonly recordedWrites: RecordedTmsWrite[] = [];
  public readonly rawPostAttempts: Array<{ awb: string; action: string; idempotencyKey: string | null }> = [];
  public readonly idempotencyStore = new Map<
    string,
    { status: number; body: Record<string, unknown>; payload: Record<string, unknown> }
  >();
  private readonly optedOutAwbs = new Set<string>();
  private readonly shipmentStatus = new Map<string, string>();
  private readonly shipmentNextAttempt = new Map<string, Record<string, unknown>>();
  private readonly shipmentPaymentMode = new Map<string, string>();
  private readonly shipmentAddress = new Map<string, Record<string, unknown>>();

  constructor(opts: FakeTmsOptions = {}) {
    this.baseUrl = (opts.baseUrl ?? "https://tms.test").replace(/\/+$/, "");
    this.validApiKey = opts.validApiKey;
    this.ndrEvents = [...(opts.ndrEvents ?? [])];
    this.pincodes = { ...DEFAULT_PINCODES, ...(opts.pincodes ?? {}) };
    this.fail429Count = opts.fail429Count ?? 0;
    this.retryAfterHeader = opts.retryAfterHeader ?? "1";
    this.fail500Count = opts.fail500Count ?? 0;
    this.lostWriteResponseCount = opts.lostWriteResponseCount ?? 0;
    this.permanent400Message = opts.permanent400Message ?? null;
    this.enforceServerRateLimit = opts.enforceServerRateLimit ?? false;
  }

  seedNdr(event: TmsNdrEvent): void {
    const idx = this.ndrEvents.findIndex((e) => e.ndr_id === event.ndr_id);
    if (idx >= 0) this.ndrEvents[idx] = event;
    else this.ndrEvents.push(event);
  }

  get fetchFn(): typeof fetch {
    return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const url = new URL(urlStr);
      const method = (init?.method ?? "GET").toUpperCase();
      const headers = new Headers(init?.headers);
      const idempotencyKey = headers.get("Idempotency-Key") ?? headers.get("idempotency-key");
      const bodyStr = typeof init?.body === "string" ? init.body : null;

      this.requests.push({
        method,
        path: url.pathname,
        search: url.search,
        idempotencyKey,
        body: bodyStr,
        timestampMs: Date.now(),
      });

      if (this.validApiKey) {
        const auth = headers.get("Authorization") ?? "";
        const keyHeader = headers.get("X-API-Key") ?? "";
        const ok =
          auth === `Bearer ${this.validApiKey}` ||
          keyHeader === this.validApiKey;
        if (!ok) {
          return jsonResponse({ error: "Unauthorized" }, 401);
        }
      }

      if (this.enforceServerRateLimit) {
        const oneMinAgo = Date.now() - 60_000;
        const recent = this.requests.filter((r) => r.timestampMs >= oneMinAgo);
        if (recent.length > 30) {
          return jsonResponse({ error: "Too many requests" }, 429, { "Retry-After": "1" });
        }
      }

      // Inject 429 / 500
      if (this.fail429Count > 0) {
        this.fail429Count--;
        return jsonResponse({ error: "Rate limit exceeded" }, 429, {
          "Retry-After": this.retryAfterHeader,
        });
      }
      if (this.fail500Count > 0) {
        this.fail500Count--;
        return jsonResponse({ error: "Upstream TMS error" }, 500);
      }

      // GET /v1/ndr
      if (method === "GET" && url.pathname === "/v1/ndr") {
        const awbFilter = url.searchParams.get("awb");
        let list = [...this.ndrEvents];
        if (awbFilter) {
          list = list.filter((e) => e.awb === awbFilter);
        }
        const page = Math.max(1, Number(url.searchParams.get("page") ?? "1"));
        const perPage = Math.max(1, Number(url.searchParams.get("per_page") ?? "50"));
        const start = (page - 1) * perPage;
        const data = list.slice(start, start + perPage);
        const nextPage = start + perPage < list.length ? page + 1 : null;
        return jsonResponse({ data, page, per_page: perPage, total: list.length, next_page: nextPage }, 200);
      }

      // GET /v1/pincodes/:pin
      const pinMatch = method === "GET" ? url.pathname.match(/^\/v1\/pincodes\/([^/]+)$/) : null;
      if (pinMatch) {
        const pin = decodeURIComponent(pinMatch[1]);
        const found = this.pincodes[pin];
        if (found) return jsonResponse(found, 200);
        if (!/^\d{6}$/.test(pin)) {
          return jsonResponse({ pincode: pin, valid: false, serviceable: false, reason: "Invalid PIN" }, 200);
        }
        return jsonResponse({ pincode: pin, valid: true, serviceable: true, city: "Bengaluru", state: "Karnataka" }, 200);
      }

      // GET /v1/shipments/:awb
      const shipGetMatch = method === "GET" ? url.pathname.match(/^\/v1\/shipments\/([^/]+)$/) : null;
      if (shipGetMatch) {
        const awb = decodeURIComponent(shipGetMatch[1]);
        const evt = this.ndrEvents.find((e) => e.awb === awb);
        if (!evt) return jsonResponse({ error: "Shipment not found" }, 404);
        return jsonResponse({
          awb,
          brand: evt.brand,
          cod_amount: evt.cod_amount,
          payment_mode: this.shipmentPaymentMode.get(awb) ?? evt.payment_mode,
          address: this.shipmentAddress.get(awb) ?? evt.address,
          status: this.shipmentStatus.get(awb) ?? "ndr_open",
          opted_out: this.optedOutAwbs.has(awb),
          next_attempt: this.shipmentNextAttempt.get(awb) ?? null,
          timeline: [],
        }, 200);
      }

      // POST /v1/shipments/:awb/(reattempt|address|payment-mode|rto|opt-out)
      const writeMatch =
        method === "POST"
          ? url.pathname.match(/^\/v1\/shipments\/([^/]+)\/(reattempt|address|payment-mode|rto|opt-out)$/)
          : null;
      if (writeMatch) {
        const awb = decodeURIComponent(writeMatch[1]);
        const action = writeMatch[2] as RecordedTmsWrite["action"];
        this.rawPostAttempts.push({ awb, action, idempotencyKey });

        if (this.permanent400Message) {
          const msg = this.permanent400Message;
          this.permanent400Message = null;
          return jsonResponse({ error: msg }, 400);
        }

        const payload = bodyStr ? (JSON.parse(bodyStr) as Record<string, unknown>) : {};

        // Idempotency deduplication
        if (idempotencyKey && this.idempotencyStore.has(idempotencyKey)) {
          const cached = this.idempotencyStore.get(idempotencyKey)!;
          return jsonResponse({ ...cached.body, idempotent_replay: true }, cached.status);
        }

        // Execute and record write server-side
        this.recordedWrites.push({
          awb,
          action,
          idempotencyKey: idempotencyKey ?? "",
          payload,
          recordedAt: new Date().toISOString(),
        });

        let responseBody: Record<string, unknown> = { ok: true, awb, action };
        if (action === "reattempt") {
          this.shipmentStatus.set(awb, "reattempt_scheduled");
          this.shipmentNextAttempt.set(awb, payload);
          responseBody = { ok: true, awb, status: "reattempt_scheduled", next_attempt: payload };
        } else if (action === "address") {
          this.shipmentStatus.set(awb, "address_updated");
          this.shipmentAddress.set(awb, payload);
          responseBody = { ok: true, awb, status: "address_updated", address: payload };
        } else if (action === "payment-mode") {
          this.shipmentStatus.set(awb, "prepaid_pending");
          this.shipmentPaymentMode.set(awb, "PREPAID");
          responseBody = {
            ok: true,
            awb,
            status: "prepaid_pending",
            payment_link: `https://pay.dellivery.test/link/${awb}`,
          };
        } else if (action === "rto") {
          this.shipmentStatus.set(awb, "rto_initiated");
          responseBody = { ok: true, awb, status: "rto_initiated" };
        } else if (action === "opt-out") {
          this.optedOutAwbs.add(awb);
          responseBody = { ok: true, awb, opted_out: true };
        }

        if (idempotencyKey) {
          this.idempotencyStore.set(idempotencyKey, {
            status: 200,
            body: responseBody,
            payload,
          });
        }

        // Simulate lost write response: server already committed, client sees network failure
        if (this.lostWriteResponseCount > 0) {
          this.lostWriteResponseCount--;
          throw new TypeError("fetch failed: connection reset after server commit");
        }

        return jsonResponse(responseBody, 200);
      }

      return jsonResponse({ error: `Unmocked endpoint: ${method} ${url.pathname}` }, 404);
    }) as typeof fetch;
  }

  hasOptedOut(awb: string): boolean {
    return this.optedOutAwbs.has(awb);
  }
}

function jsonResponse(
  body: unknown,
  status: number,
  extraHeaders: Record<string, string> = {}
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...extraHeaders,
    },
  });
}

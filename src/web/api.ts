import type {
  BrandSettings,
  ChatMessageView,
  ConversationView,
  DemoCaseSummary,
  LanguagePreference,
  OpsCaseDetailView,
  OpsKpiSummary,
  OpsQueueItem,
  PincodeCheckResult,
  TmsActionType,
  TmsWriteStatus,
} from "@shared/contracts";

export class ApiError extends Error {
  status: number;
  data: unknown;

  constructor(status: number, message: string, data?: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.data = data;
  }
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (init?.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }

  let res: Response;
  try {
    res = await fetch(url, {
      ...init,
      headers,
      credentials: "same-origin",
    });
  } catch (err) {
    throw new ApiError(
      0,
      err instanceof Error ? err.message : "Network error. Please check your connection."
    );
  }

  let parsed: unknown = null;
  const contentType = res.headers.get("content-type") || "";
  if (contentType.includes("application/json")) {
    try {
      parsed = await res.json();
    } catch {
      parsed = null;
    }
  } else {
    const text = await res.text().catch(() => "");
    parsed = text ? { error: text } : null;
  }

  if (!res.ok) {
    const msg =
      parsed &&
      typeof parsed === "object" &&
      "error" in parsed &&
      typeof (parsed as Record<string, unknown>).error === "string"
        ? String((parsed as Record<string, unknown>).error)
        : parsed &&
            typeof parsed === "object" &&
            "message" in parsed &&
            typeof (parsed as Record<string, unknown>).message === "string"
          ? String((parsed as Record<string, unknown>).message)
          : `Request failed (${res.status})`;
    throw new ApiError(res.status, msg, parsed);
  }

  return parsed as T;
}

// --- Customer Chat & Pincode APIs ---

export async function fetchDemoCases(): Promise<DemoCaseSummary[]> {
  const res = await requestJson<{ cases: DemoCaseSummary[]; tms_configured?: boolean }>(
    "/api/chat/demo-cases"
  );
  return res.cases || [];
}

export async function createOrOpenConversation(awb: string): Promise<ConversationView> {
  return requestJson<ConversationView>("/api/chat/conversations", {
    method: "POST",
    body: JSON.stringify({ awb }),
  });
}

export async function fetchConversation(conversationId: string): Promise<ConversationView> {
  return requestJson<ConversationView>(
    `/api/chat/conversations/${encodeURIComponent(conversationId)}`
  );
}

export async function sendCustomerMessage(
  conversationId: string,
  text: string,
  structured?: Record<string, unknown>
): Promise<{ conversation: ConversationView; reply_messages: ChatMessageView[] }> {
  return requestJson<{ conversation: ConversationView; reply_messages: ChatMessageView[] }>(
    `/api/chat/conversations/${encodeURIComponent(conversationId)}/messages`,
    {
      method: "POST",
      body: JSON.stringify(structured ? { text, structured } : { text }),
    }
  );
}

export async function updateConversationLanguage(
  conversationId: string,
  preference: LanguagePreference
): Promise<ConversationView> {
  return requestJson<ConversationView>(
    `/api/chat/conversations/${encodeURIComponent(conversationId)}/language`,
    {
      method: "POST",
      body: JSON.stringify({ preference }),
    }
  );
}

export async function confirmConversationAction(
  conversationId: string,
  body: {
    decision: "confirm" | "edit" | "cancel";
    overridePayload?: Record<string, unknown>;
  }
): Promise<{ conversation: ConversationView; reply_messages: ChatMessageView[] }> {
  return requestJson<{ conversation: ConversationView; reply_messages: ChatMessageView[] }>(
    `/api/chat/conversations/${encodeURIComponent(conversationId)}/confirm`,
    {
      method: "POST",
      body: JSON.stringify(body),
    }
  );
}

export async function checkPincode(pincode: string): Promise<PincodeCheckResult> {
  return requestJson<PincodeCheckResult>(
    `/api/pincodes/${encodeURIComponent(pincode.trim())}/check`,
    { method: "POST" }
  );
}

// --- Ops Console APIs ---

export async function checkOpsSession(): Promise<{
  authenticated: boolean;
  username: string | null;
}> {
  return requestJson<{ authenticated: boolean; username: string | null }>("/api/ops/me");
}

export async function opsLogin(
  username: string,
  password: string
): Promise<{ authenticated: boolean; username: string }> {
  return requestJson<{ authenticated: boolean; username: string }>("/api/ops/login", {
    method: "POST",
    body: JSON.stringify({ username, password }),
  });
}

export async function opsLogout(): Promise<{ ok: boolean }> {
  return requestJson<{ ok: boolean }>("/api/ops/logout", {
    method: "POST",
  });
}

export async function fetchOpsKpis(): Promise<OpsKpiSummary> {
  return requestJson<OpsKpiSummary>("/api/ops/kpis");
}

export interface OpsQueueFilters {
  search?: string;
  status?: string;
  reason_code?: string;
  language?: string;
  brand?: string;
  bot_paused?: boolean;
}

export async function fetchOpsQueue(filters: OpsQueueFilters = {}): Promise<OpsQueueItem[]> {
  const params = new URLSearchParams();
  if (filters.search?.trim()) params.set("search", filters.search.trim());
  if (filters.status && filters.status !== "all") params.set("status", filters.status);
  if (filters.reason_code && filters.reason_code !== "all") {
    params.set("reason_code", filters.reason_code);
  }
  if (filters.language && filters.language !== "all") params.set("language", filters.language);
  if (filters.brand && filters.brand !== "all") params.set("brand", filters.brand);
  if (filters.bot_paused) params.set("bot_paused", "true");
  const qs = params.toString();
  const url = qs ? `/api/ops/queue?${qs}` : "/api/ops/queue";
  const res = await requestJson<{ items: OpsQueueItem[] }>(url);
  return res.items || [];
}

export async function fetchOpsCaseDetail(caseId: string): Promise<OpsCaseDetailView> {
  return requestJson<OpsCaseDetailView>(`/api/ops/cases/${encodeURIComponent(caseId)}`);
}

export async function toggleOpsTakeover(
  caseId: string,
  paused: boolean,
  note?: string
): Promise<{ conversation: ConversationView }> {
  return requestJson<{ conversation: ConversationView }>(
    `/api/ops/cases/${encodeURIComponent(caseId)}/takeover`,
    {
      method: "POST",
      body: JSON.stringify(note ? { paused, note } : { paused }),
    }
  );
}

export async function sendOpsReply(
  caseId: string,
  text: string
): Promise<{ conversation: ConversationView }> {
  return requestJson<{ conversation: ConversationView }>(
    `/api/ops/cases/${encodeURIComponent(caseId)}/reply`,
    {
      method: "POST",
      body: JSON.stringify({ text }),
    }
  );
}

export interface OpsCorrectActionResponse extends OpsCaseDetailView {
  ok: boolean;
  status: TmsWriteStatus | string;
  error?: string | null;
}

export async function submitOpsCorrectAction(
  caseId: string,
  body: {
    action_type: Exclude<TmsActionType, "opt_out">;
    payload: Record<string, unknown>;
    note: string;
  }
): Promise<OpsCorrectActionResponse> {
  return requestJson<OpsCorrectActionResponse>(
    `/api/ops/cases/${encodeURIComponent(caseId)}/correct-action`,
    {
      method: "POST",
      body: JSON.stringify(body),
    }
  );
}

export interface PollNowResult {
  poll: Record<string, unknown>;
  reminders: Record<string, unknown>;
}

export async function triggerOpsPollNow(): Promise<PollNowResult> {
  return requestJson<PollNowResult>("/api/ops/poll-now", {
    method: "POST",
  });
}

export async function fetchOpsBrands(): Promise<BrandSettings[]> {
  const res = await requestJson<{ brands: BrandSettings[] }>("/api/ops/brands");
  return res.brands || [];
}

export async function updateOpsBrand(
  brand: string,
  settings: Partial<Omit<BrandSettings, "brand" | "updated_at">>
): Promise<BrandSettings> {
  return requestJson<BrandSettings>(`/api/ops/brands/${encodeURIComponent(brand)}`, {
    method: "PUT",
    body: JSON.stringify(settings),
  });
}

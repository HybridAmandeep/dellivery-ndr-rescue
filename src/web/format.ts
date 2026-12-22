import type {
  DeliverySlot,
  LanguagePreference,
  NdrReasonCode,
  ShipmentStatus,
  SupportedLanguage,
  TmsWriteStatus,
} from "@shared/contracts";

export function formatIstTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  }).format(d);
}

export function formatIstDateTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata",
    day: "2-digit",
    month: "short",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  }).format(d);
}

export function formatRelativeTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const diffMin = Math.round((Date.now() - d.getTime()) / 60000);
  if (diffMin < 1) return "Just now";
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return formatIstDateTime(iso);
}

export function formatInr(amount: number | null | undefined): string {
  if (amount === null || amount === undefined || Number.isNaN(amount)) return "—";
  return new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    maximumFractionDigits: amount % 1 === 0 ? 0 : 2,
  }).format(amount);
}

export function formatCostInr(amount: number | null | undefined): string {
  if (amount === null || amount === undefined || Number.isNaN(amount)) return "—";
  return `₹${amount.toFixed(amount >= 1 ? 2 : 3)}`;
}

export type BadgeTone = "neutral" | "olive" | "brick";

export function getShipmentStatusMeta(status: ShipmentStatus): {
  label: string;
  tone: BadgeTone;
  icon: string;
} {
  switch (status) {
    case "resolved_reattempt":
      return { label: "Re-attempt scheduled", tone: "olive", icon: "check_circle" };
    case "resolved_address":
      return { label: "Address updated", tone: "olive", icon: "check_circle" };
    case "resolved_prepaid":
      return { label: "Prepaid link ready", tone: "olive", icon: "check_circle" };
    case "resolved_rto":
      return { label: "RTO queued", tone: "brick", icon: "assignment_return" };
    case "escalated":
      return { label: "Escalated", tone: "brick", icon: "support_agent" };
    case "pending_write":
      return { label: "Pending carrier", tone: "neutral", icon: "sync" };
    case "pending_confirmation":
      return { label: "Confirm action", tone: "neutral", icon: "rate_review" };
    case "opted_out":
      return { label: "Opted out", tone: "neutral", icon: "notifications_off" };
    case "closed_polite":
      return { label: "Closed", tone: "neutral", icon: "block" };
    case "contacted":
      return { label: "Awaiting reply", tone: "neutral", icon: "schedule" };
    case "open":
    default:
      return { label: "Action needed", tone: "neutral", icon: "schedule" };
  }
}

export function getWriteStatusMeta(status: TmsWriteStatus): {
  label: string;
  tone: BadgeTone;
  icon: string;
} {
  switch (status) {
    case "confirmed":
      return { label: "Confirmed", tone: "olive", icon: "check_circle" };
    case "needs_retry":
      return { label: "Retry needed", tone: "brick", icon: "error" };
    case "failed_permanent":
      return { label: "Failed", tone: "brick", icon: "cancel" };
    case "in_flight":
      return { label: "In flight", tone: "neutral", icon: "sync" };
    case "pending":
    default:
      return { label: "Pending", tone: "neutral", icon: "hourglass_top" };
  }
}

export function formatReasonCode(code: NdrReasonCode): string {
  switch (code) {
    case "CUSTOMER_NOT_REACHABLE":
      return "Customer unavailable";
    case "ADDRESS_ISSUE":
      return "Address issue";
    case "FUTURE_DELIVERY_REQUESTED":
      return "Future date requested";
    case "CUSTOMER_REFUSED":
      return "Customer refused";
    case "COD_NOT_READY":
      return "COD not ready";
    default:
      return code.replace(/_/g, " ").toLowerCase().replace(/^\w/, (c) => c.toUpperCase());
  }
}

export function formatLanguageLabel(lang: SupportedLanguage | LanguagePreference): string {
  switch (lang) {
    case "auto":
      return "Auto";
    case "en":
      return "English";
    case "hinglish":
      return "Hinglish";
    case "hi":
      return "हिंदी";
    case "ta":
      return "தமிழ்";
    default:
      return lang;
  }
}

export function formatSlotShort(slot: DeliverySlot | string | null | undefined): string {
  switch (slot) {
    case "morning":
      return "Morning (9 AM–1 PM)";
    case "afternoon":
      return "Afternoon (1–5 PM)";
    case "evening":
      return "Evening (5–9 PM)";
    default:
      return slot || "—";
  }
}

export function summarizePayload(payload: Record<string, unknown> | null | undefined): string {
  if (!payload || Object.keys(payload).length === 0) return "—";
  const parts: string[] = [];
  if (typeof payload.date === "string") parts.push(payload.date);
  if (typeof payload.slot === "string") parts.push(payload.slot);
  if (typeof payload.line1 === "string") parts.push(payload.line1);
  if (typeof payload.city === "string") parts.push(payload.city);
  if (typeof payload.pincode === "string") parts.push(`PIN ${payload.pincode}`);
  if (typeof payload.mode === "string") parts.push(`mode: ${payload.mode}`);
  if (typeof payload.reason === "string") parts.push(`reason: ${payload.reason}`);
  if (typeof payload.note === "string" && payload.note.trim()) parts.push(`note: ${payload.note}`);
  return parts.length > 0 ? parts.join(" · ") : JSON.stringify(payload);
}

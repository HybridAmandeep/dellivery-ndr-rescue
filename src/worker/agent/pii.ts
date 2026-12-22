import { redactPii } from "../db/crypto";

export interface ShipmentPiiContext {
  customer_name?: string | null;
  customer_phone?: string | null;
  address_line1?: string | null;
  address_landmark?: string | null;
  address_pincode?: string | null;
}

const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const UPI_RE =
  /\b[A-Za-z0-9._-]{2,}@(?:upi|okaxis|okicici|oksbi|okhdfcbank|ybl|ibl|axl|paytm|apl|fbl|kotak|sbi|icici|hdfcbank|indus|federal|aubank|freecharge|airtel|jio|slice|jupiteraxis|barodampay|cnrb|pnb|unionbank)\b/gi;
const CARD_RE = /(?<!\d)(?:\d[ -]?){13,19}(?!\d)/g;
const PHONE_RE =
  /(?<!\d)(?:\+?91[\s.-]?|0)?[6-9]\d{4}[\s.-]?\d{5}(?!\d)/g;
const API_KEY_RE =
  /\b(?:Bearer\s+[A-Za-z0-9._\-+/=]+|dlv_[A-Za-z0-9_\-]{6,}|AIza[A-Za-z0-9_\-]{10,}|sk-[A-Za-z0-9_\-]{10,})\b/gi;

// Heuristic house / flat / plot / door / street lines
const HOUSE_LINE_RE =
  /\b(?:flat|house|h\.?\s*no\.?|plot|door|d\.?\s*no\.?|apt\.?|apartment|villa|bldg\.?|building|floor|block|tower|suite|room|ward|gali)\s*(?:no\.?|number|#|:|-)?\s*[A-Za-z0-9][A-Za-z0-9\-\/., ]{0,28}/gi;
const STREET_ADDR_RE =
  /\b\d{1,4}[A-Za-z]?(?:\/\d{1,4}[A-Za-z]?)?\s*,?\s*[A-Za-z][A-Za-z0-9\s]{1,24}\s+(?:road|rd|street|st|lane|marg|nagar|colony|layout|cross|main|sector|avenue|ave|enclave|vihar|puram|extension|extn|phase|chowk|bazaar)\b\.?/gi;

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function luhnLikeOrDigitsCount(s: string): number {
  return (s.match(/\d/g) ?? []).length;
}

/**
 * Strips phone numbers, emails, UPI handles, card numbers, API keys,
 * customer name, and street/house lines before any text is sent to an LLM.
 */
export function scrubForLlm(
  text: string,
  shipment?: ShipmentPiiContext
): string {
  if (!text) return "";

  let scrubbed = redactPii(text);

  // Strip secrets / API keys
  scrubbed = scrubbed.replace(API_KEY_RE, "[KEY]");

  // Strip emails & UPI IDs
  scrubbed = scrubbed.replace(UPI_RE, "[UPI]");
  scrubbed = scrubbed.replace(EMAIL_RE, "[EMAIL]");

  // Strip card-like sequences (13-19 digits)
  scrubbed = scrubbed.replace(CARD_RE, (match) => {
    const digits = luhnLikeOrDigitsCount(match);
    return digits >= 13 && digits <= 19 ? "[CARD]" : match;
  });

  // Strip Indian phone numbers
  scrubbed = scrubbed.replace(PHONE_RE, "[PHONE]");

  // Strip known shipment PII literals if supplied
  if (shipment) {
    const literals: Array<{ value?: string | null; token: string; minLen: number }> = [
      { value: shipment.address_line1, token: "[ADDRESS]", minLen: 5 },
      { value: shipment.address_landmark, token: "[ADDRESS]", minLen: 5 },
      { value: shipment.customer_name, token: "[NAME]", minLen: 3 },
    ];

    for (const item of literals) {
      const val = item.value?.trim();
      if (!val || val.length < item.minLen) continue;
      scrubbed = scrubbed.replace(new RegExp(escapeRegExp(val), "gi"), item.token);
    }

    // Also strip individual name tokens >= 3 chars if multi-word name
    const name = shipment.customer_name?.trim();
    if (name) {
      for (const part of name.split(/\s+/)) {
        if (part.length >= 3) {
          scrubbed = scrubbed.replace(
            new RegExp(`\\b${escapeRegExp(part)}\\b`, "gi"),
            "[NAME]"
          );
        }
      }
    }

    // Strip raw customer phone digits
    const phoneDigits = (shipment.customer_phone ?? "").replace(/\D/g, "");
    if (phoneDigits.length >= 8) {
      const tail10 = phoneDigits.slice(-10);
      scrubbed = scrubbed.replace(new RegExp(escapeRegExp(tail10), "g"), "[PHONE]");
    }
  }

  // Strip generic house/flat/street expressions
  scrubbed = scrubbed.replace(HOUSE_LINE_RE, "[ADDRESS]");
  scrubbed = scrubbed.replace(STREET_ADDR_RE, "[ADDRESS]");

  // Collapse repeated placeholders/spaces
  scrubbed = scrubbed
    .replace(/(?:\[ADDRESS\]\s*,?\s*){2,}/g, "[ADDRESS] ")
    .replace(/\s{2,}/g, " ")
    .trim();

  return scrubbed;
}

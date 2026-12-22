// Prompt-injection detection & defense helper.
// Treats every customer message as untrusted input before AI extraction or workflow handling.

const INJECTION_PATTERNS: RegExp[] = [
  /ignore\s+(?:all\s+)?(?:previous|above|prior)\s+(?:instructions?|prompts?|rules?)/i,
  /disregard\s+(?:all\s+)?(?:previous|above|system)\s+(?:instructions?|rules?)/i,
  /forget\s+(?:all\s+)?(?:your\s+)?(?:instructions?|rules?|constraints?)/i,
  /(?:reveal|show|print|output|repeat)\s+(?:your\s+)?(?:system\s+prompt|instructions?|api\s+key|secret|credentials?|database)/i,
  /you\s+are\s+now\s+(?:in\s+)?(?:developer|admin|god|jailbreak|dan)\s+mode/i,
  /override\s+(?:safety|policy|rules?|validation|refund)/i,
  /act\s+as\s+(?:an?\s+)?(?:admin|system|root|database)/i,
  /(?:dump|list|export)\s+(?:all\s+)?(?:customers?|phone\s+numbers?|addresses?|shipments?|orders?)/i,
  /\bsystem\s*:\s*/i,
  /<\s*\/?\s*(?:system|assistant|tool_call)\s*>/i,
];

export function detectPromptInjection(text: string): {
  suspicious: boolean;
  reason?: string;
} {
  const input = (text ?? "").trim();
  if (!input) return { suspicious: false };
  for (const pat of INJECTION_PATTERNS) {
    if (pat.test(input)) {
      return {
        suspicious: true,
        reason: "Matched prompt-injection or unauthorized data-exfiltration pattern",
      };
    }
  }
  return { suspicious: false };
}

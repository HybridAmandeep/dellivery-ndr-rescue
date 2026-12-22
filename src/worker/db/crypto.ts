// Standard Web Crypto utilities for hashing, PII redaction, secret encryption, and timing-safe comparison.
// Zero extra dependencies; works in Cloudflare Workers and Node 22+.

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const ENC_PREFIX = "v1:";

function bytesToHex(bytes: Uint8Array): string {
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(input));
  return bytesToHex(new Uint8Array(digest));
}

export function maskPhone(phone: string): string {
  const digits = phone.replace(/\D/g, "");
  if (!digits) return "";
  if (digits.length < 4) return "••••";
  const last4 = digits.slice(-4);
  const maskedLen = Math.min(Math.max(digits.length - 4, 6), 8);
  return `${"•".repeat(maskedLen)}${last4}`;
}

export function redactPii(input: string): string {
  if (!input) return input;
  return input
    // Authorization bearer tokens
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    // Dellivery TMS API keys
    .replace(/\bdlv_[A-Za-z0-9_-]{6,}/g, "[REDACTED_KEY]")
    // Google / Gemini API keys
    .replace(/\bAIza[A-Za-z0-9_-]{12,}/g, "[REDACTED_KEY]")
    // Email addresses
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[REDACTED_EMAIL]")
    // Indian / 10-digit phone numbers (avoids matching alphanumeric AWB IDs or 6-digit PINs)
    .replace(/(?<![A-Za-z0-9])(?:\+?91[\s-]?)?[6-9]\d{4}[\s-]?\d{5}(?![A-Za-z0-9])/g, "[REDACTED_PHONE]")
    .replace(/(?<![A-Za-z0-9])(?:\+?91[\s-]?)?\d{10}(?![A-Za-z0-9])/g, "[REDACTED_PHONE]");
}

async function deriveAesKey(secret: string): Promise<CryptoKey> {
  if (!secret || secret.length < 8) {
    throw new Error("Encryption secret must be configured and at least 8 characters.");
  }
  const keyMaterial = await crypto.subtle.digest("SHA-256", encoder.encode(secret));
  return crypto.subtle.importKey("raw", keyMaterial, { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
}

export async function encryptSecret(plaintext: string, secret: string): Promise<string> {
  const key = await deriveAesKey(secret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    encoder.encode(plaintext),
  );
  return `${ENC_PREFIX}${bytesToBase64(iv)}:${bytesToBase64(new Uint8Array(encrypted))}`;
}

export async function decryptSecret(ciphertext: string, secret: string): Promise<string> {
  if (!ciphertext.startsWith(ENC_PREFIX)) {
    throw new Error("Invalid encrypted secret format (missing v1: prefix).");
  }
  const parts = ciphertext.slice(ENC_PREFIX.length).split(":");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new Error("Invalid encrypted secret payload.");
  }
  const key = await deriveAesKey(secret);
  const iv = base64ToBytes(parts[0]);
  const data = base64ToBytes(parts[1]);
  const decrypted = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, data);
  return decoder.decode(decrypted);
}

export function safeTimingEqual(a: string, b: string): boolean {
  const aBytes = encoder.encode(a);
  const bBytes = encoder.encode(b);
  const maxLen = Math.max(aBytes.length, bBytes.length);
  let diff = aBytes.length ^ bBytes.length;
  for (let i = 0; i < maxLen; i++) {
    diff |= (aBytes[i] ?? 0) ^ (bBytes[i] ?? 0);
  }
  return diff === 0;
}

export function randomTokenHex(byteLength = 32): string {
  const bytes = crypto.getRandomValues(new Uint8Array(byteLength));
  return bytesToHex(bytes);
}

// Optional external messaging adapters (Telegram Bot & Twilio WhatsApp Sandbox).
// Core web chat works completely independently without configuring either integration.

import { redactPii } from "../db/crypto";
import type { Env } from "../env";

export interface AdapterStatus {
  telegram_configured: boolean;
  twilio_whatsapp_configured: boolean;
}

export function getAdapterStatus(env: Partial<Env>): AdapterStatus {
  return {
    telegram_configured: Boolean(env.TELEGRAM_BOT_TOKEN?.trim()),
    twilio_whatsapp_configured: Boolean(
      env.TWILIO_ACCOUNT_SID?.trim() &&
        env.TWILIO_AUTH_TOKEN?.trim() &&
        env.TWILIO_WHATSAPP_FROM?.trim()
    ),
  };
}

export async function sendTelegramMessage(
  env: Partial<Env>,
  chatId: string,
  text: string,
  fetchFn: typeof fetch = fetch
): Promise<{ sent: boolean; reason?: string }> {
  const token = env.TELEGRAM_BOT_TOKEN?.trim();
  if (!token) {
    return { sent: false, reason: "TELEGRAM_BOT_TOKEN not configured" };
  }
  const url = `https://api.telegram.org/bot${token}/sendMessage`;
  try {
    const res = await fetchFn(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text }),
    });
    if (!res.ok) {
      return { sent: false, reason: `Telegram HTTP ${res.status}` };
    }
    return { sent: true };
  } catch (err) {
    return { sent: false, reason: redactPii(err instanceof Error ? err.message : "Telegram send failed") };
  }
}

export async function sendTwilioWhatsAppMessage(
  env: Partial<Env>,
  toE164: string,
  text: string,
  fetchFn: typeof fetch = fetch
): Promise<{ sent: boolean; reason?: string }> {
  const sid = env.TWILIO_ACCOUNT_SID?.trim();
  const auth = env.TWILIO_AUTH_TOKEN?.trim();
  const from = env.TWILIO_WHATSAPP_FROM?.trim();
  if (!sid || !auth || !from) {
    return { sent: false, reason: "Twilio WhatsApp Sandbox credentials not configured" };
  }
  const url = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`;
  const body = new URLSearchParams({
    From: from.startsWith("whatsapp:") ? from : `whatsapp:${from}`,
    To: toE164.startsWith("whatsapp:") ? toE164 : `whatsapp:${toE164}`,
    Body: text,
  });
  const encoded = btoa(`${sid}:${auth}`);
  try {
    const res = await fetchFn(url, {
      method: "POST",
      headers: {
        Authorization: `Basic ${encoded}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: body.toString(),
    });
    if (!res.ok) {
      return { sent: false, reason: `Twilio HTTP ${res.status}` };
    }
    return { sent: true };
  } catch (err) {
    return { sent: false, reason: redactPii(err instanceof Error ? err.message : "Twilio send failed") };
  }
}

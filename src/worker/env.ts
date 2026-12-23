// Cloudflare Worker bindings interface (kept separate from browser-shared contracts).

export interface Env {
  DB: D1Database;
  ASSETS?: Fetcher;
  TMS_BASE_URL: string;
  TMS_API_KEY?: string;
  TMS_TENANT_ID?: string;
  EVAL_ENABLED?: string;
  ENABLE_EVAL_ENDPOINTS?: string;
  OPS_USERNAME?: string;
  OPS_PASSWORD?: string;
  SESSION_SECRET?: string;
  WEBHOOK_SECRET?: string;
  GEMINI_API_KEY?: string;
  REMINDER_DELAY_MINUTES?: string;
  ESCALATION_AFTER_REMINDER_MINUTES?: string;
  POLL_INTERVAL_MINUTES?: string;
  POLL_MAX_PAGES?: string;
  ALLOWED_ORIGIN?: string;
  // Optional external messaging adapters (not required for core web chat)
  TELEGRAM_BOT_TOKEN?: string;
  TWILIO_ACCOUNT_SID?: string;
  TWILIO_AUTH_TOKEN?: string;
  TWILIO_WHATSAPP_FROM?: string;
}

import type {
  AvailableDateOption,
  DeliverySlot,
  SupportedLanguage,
} from "../../../shared/contracts";

export const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function toEpochMs(input?: Date | number | string): number {
  if (input === undefined) return Date.now();
  if (typeof input === "number") return input;
  if (input instanceof Date) return input.getTime();
  const parsed = Date.parse(input);
  return Number.isNaN(parsed) ? Date.now() : parsed;
}

/**
 * Returns a Date whose UTC getters correspond to wall-clock IST (UTC+05:30).
 */
export function getIstNow(now?: Date | number | string): Date {
  return new Date(toEpochMs(now) + IST_OFFSET_MS);
}

/**
 * Formats a timestamp as YYYY-MM-DD in IST.
 */
export function toIstDateString(now?: Date | number | string): string {
  const ist = getIstNow(now);
  const y = ist.getUTCFullYear();
  const m = String(ist.getUTCMonth() + 1).padStart(2, "0");
  const d = String(ist.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/**
 * Formats a timestamp as HH:MM (24h) in IST.
 */
export function toIstTimeString(now?: Date | number | string): string {
  const ist = getIstNow(now);
  const h = String(ist.getUTCHours()).padStart(2, "0");
  const m = String(ist.getUTCMinutes()).padStart(2, "0");
  return `${h}:${m}`;
}

/**
 * Formats a timestamp as ISO-8601 with +05:30 offset.
 */
export function toIstTimestampIso(now?: Date | number | string): string {
  const ist = getIstNow(now);
  return ist.toISOString().replace("Z", "+05:30");
}

function parseDateParts(dateStr: string): { y: number; m: number; d: number } | null {
  const match = DATE_RE.exec(dateStr.trim());
  if (!match) return null;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  const probe = new Date(Date.UTC(y, m - 1, d));
  if (
    probe.getUTCFullYear() !== y ||
    probe.getUTCMonth() !== m - 1 ||
    probe.getUTCDate() !== d
  ) {
    return null;
  }
  return { y, m, d };
}

function dateStrToUtcDayMs(dateStr: string): number | null {
  const parts = parseDateParts(dateStr);
  if (!parts) return null;
  return Date.UTC(parts.y, parts.m - 1, parts.d);
}

function utcDayMsToDateStr(ms: number): string {
  const dt = new Date(ms);
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const d = String(dt.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function isSundayIst(dateStr: string): boolean {
  const ms = dateStrToUtcDayMs(dateStr);
  if (ms === null) return false;
  return new Date(ms).getUTCDay() === 0;
}

export function addDaysToDateStr(dateStr: string, days: number): string {
  const ms = dateStrToUtcDayMs(dateStr);
  if (ms === null) {
    throw new Error(`Invalid date string: ${dateStr}`);
  }
  return utcDayMsToDateStr(ms + days * DAY_MS);
}

export function diffDaysFromIstToday(
  dateStr: string,
  now?: Date | number | string
): number | null {
  const targetMs = dateStrToUtcDayMs(dateStr);
  if (targetMs === null) return null;
  const todayMs = dateStrToUtcDayMs(toIstDateString(now))!;
  return Math.round((targetMs - todayMs) / DAY_MS);
}

const WEEKDAYS: Record<SupportedLanguage, string[]> = {
  en: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"],
  hinglish: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"],
  hi: ["रवि", "सोम", "मंगल", "बुध", "गुरु", "शुक्र", "शनि"],
  ta: ["ஞாயி", "திங்", "செவ்", "புதன்", "வியா", "வெள்", "சனி"],
};

const MONTHS_SHORT: Record<SupportedLanguage, string[]> = {
  en: ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"],
  hinglish: ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"],
  hi: ["जन", "फर", "मार्च", "अप्रै", "मई", "जून", "जुला", "अग", "सित", "अक्टू", "नवं", "दिस"],
  ta: ["ஜன", "பிப்", "மார்", "ஏப்", "மே", "ஜூன்", "ஜூலை", "ஆக", "செப்", "அக்", "நவ", "டிச"],
};

const RELATIVE_LABELS: Record<
  SupportedLanguage,
  { today: string; tomorrow: string; dayAfter: string }
> = {
  en: { today: "Today", tomorrow: "Tomorrow", dayAfter: "Day after" },
  hinglish: { today: "Aaj", tomorrow: "Kal", dayAfter: "Parso" },
  hi: { today: "आज", tomorrow: "कल", dayAfter: "परसों" },
  ta: { today: "இன்று", tomorrow: "நாளை", dayAfter: "நாளை மறுநாள்" },
};

export function getWeekdayShort(
  dateStr: string,
  lang: SupportedLanguage = "en"
): string {
  const ms = dateStrToUtcDayMs(dateStr);
  if (ms === null) return "";
  const dow = new Date(ms).getUTCDay();
  return WEEKDAYS[lang][dow] ?? WEEKDAYS.en[dow];
}

export function formatShortDate(
  dateStr: string,
  lang: SupportedLanguage = "en"
): string {
  const parts = parseDateParts(dateStr);
  if (!parts) return dateStr;
  const mon = MONTHS_SHORT[lang][parts.m - 1] ?? MONTHS_SHORT.en[parts.m - 1];
  return `${parts.d} ${mon}`;
}

export function formatDateDisplay(
  dateStr: string,
  lang: SupportedLanguage,
  now?: Date | number | string
): string {
  const diff = diffDaysFromIstToday(dateStr, now);
  const short = formatShortDate(dateStr, lang);
  const wd = getWeekdayShort(dateStr, lang);
  if (diff === 0) return `${RELATIVE_LABELS[lang].today} (${short})`;
  if (diff === 1) return `${RELATIVE_LABELS[lang].tomorrow} (${short})`;
  if (diff === 2) return `${RELATIVE_LABELS[lang].dayAfter} (${short})`;
  return `${wd}, ${short}`;
}

export function formatSlotLabel(
  slot: DeliverySlot,
  lang: SupportedLanguage
): string {
  const map: Record<SupportedLanguage, Record<DeliverySlot, string>> = {
    en: {
      morning: "Morning (9 AM - 12 PM)",
      afternoon: "Afternoon (12 PM - 4 PM)",
      evening: "Evening (4 PM - 8 PM)",
    },
    hinglish: {
      morning: "Subah (9 AM - 12 PM)",
      afternoon: "Dopahar (12 PM - 4 PM)",
      evening: "Shaam (4 PM - 8 PM)",
    },
    hi: {
      morning: "सुबह (9 बजे - 12 बजे)",
      afternoon: "दोपहर (12 बजे - 4 बजे)",
      evening: "शाम (4 बजे - 8 बजे)",
    },
    ta: {
      morning: "காலை (9 AM - 12 PM)",
      afternoon: "மதியம் (12 PM - 4 PM)",
      evening: "மாலை (4 PM - 8 PM)",
    },
  };
  return map[lang][slot];
}

/**
 * Returns available delivery reattempt dates strictly within today..+3 days (IST),
 * skipping Sundays. Never emits day_offset > 3 or a Sunday.
 */
export function getAvailableDates(
  lang: SupportedLanguage,
  now?: Date | number | string
): AvailableDateOption[] {
  const today = toIstDateString(now);
  const out: AvailableDateOption[] = [];

  for (let offset = 0; offset <= 3; offset++) {
    const date = addDaysToDateStr(today, offset);
    if (isSundayIst(date)) continue;
    const weekday = getWeekdayShort(date, lang);
    const short = formatShortDate(date, lang);
    const label =
      offset === 0
        ? `${RELATIVE_LABELS[lang].today}, ${short}`
        : offset === 1
          ? `${RELATIVE_LABELS[lang].tomorrow}, ${short}`
          : offset === 2
            ? `${RELATIVE_LABELS[lang].dayAfter}, ${short}`
            : `${weekday}, ${short}`;
    out.push({
      date,
      day_offset: offset,
      weekday,
      label,
    });
  }

  return out;
}

export interface ResolvedDayOffset {
  date: string;
  dayOffset: number;
  shiftedFromSunday: boolean;
  outOfRange: boolean;
}

/**
 * Resolves a day offset from IST today, shifting forward by 1 day if the target lands on Sunday.
 */
export function resolveDayOffset(
  offset: number,
  now?: Date | number | string
): ResolvedDayOffset {
  const today = toIstDateString(now);
  let effectiveOffset = offset;
  let date = addDaysToDateStr(today, effectiveOffset);
  let shiftedFromSunday = false;

  if (isSundayIst(date)) {
    effectiveOffset += 1;
    date = addDaysToDateStr(today, effectiveOffset);
    shiftedFromSunday = true;
  }

  return {
    date,
    dayOffset: effectiveOffset,
    shiftedFromSunday,
    outOfRange: effectiveOffset < 0 || effectiveOffset > 3,
  };
}

export interface DateValidationResult {
  valid: boolean;
  reason?: "format" | "past" | "sunday" | "too_far";
  date?: string;
  dayOffset?: number;
  suggestedDates?: AvailableDateOption[];
}

/**
 * Validates that a YYYY-MM-DD date string is a real calendar date in IST,
 * is not in the past, is not a Sunday, and is at most 3 days from IST today.
 */
export function validateReattemptDate(
  dateStr: string,
  now?: Date | number | string,
  lang: SupportedLanguage = "en"
): DateValidationResult {
  const trimmed = dateStr.trim();
  if (!parseDateParts(trimmed)) {
    return {
      valid: false,
      reason: "format",
      suggestedDates: getAvailableDates(lang, now),
    };
  }

  const diff = diffDaysFromIstToday(trimmed, now);
  if (diff === null) {
    return {
      valid: false,
      reason: "format",
      suggestedDates: getAvailableDates(lang, now),
    };
  }

  if (diff < 0) {
    return {
      valid: false,
      reason: "past",
      suggestedDates: getAvailableDates(lang, now),
    };
  }

  if (isSundayIst(trimmed)) {
    return {
      valid: false,
      reason: "sunday",
      suggestedDates: getAvailableDates(lang, now),
    };
  }

  if (diff > 3) {
    return {
      valid: false,
      reason: "too_far",
      suggestedDates: getAvailableDates(lang, now),
    };
  }

  return {
    valid: true,
    date: trimmed,
    dayOffset: diff,
  };
}

/**
 * Resolves a weekday index (0 = Sun .. 6 = Sat) to the nearest upcoming IST date (today..+6).
 */
export function resolveWeekdayToDate(
  targetWeekday: number,
  now?: Date | number | string
): { date: string; dayOffset: number } {
  const today = toIstDateString(now);
  const todayMs = dateStrToUtcDayMs(today)!;
  const currentDow = new Date(todayMs).getUTCDay();
  let delta = (targetWeekday - currentDow + 7) % 7;
  // If someone explicitly names today's weekday, treat delta = 0 (today).
  if (delta < 0) delta += 7;
  return {
    date: addDaysToDateStr(today, delta),
    dayOffset: delta,
  };
}

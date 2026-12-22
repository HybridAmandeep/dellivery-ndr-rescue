import type {
  AddressPayload,
  AvailableDateOption,
  BrandSettings,
  ConversationState,
  DeliverySlot,
  LanguagePreference,
  NdrReasonCode,
  PendingAction,
  QuickReplyOption,
  ReattemptPayload,
  SafeShipmentView,
  SupportedLanguage,
  TmsActionType,
} from "../../../shared/contracts";
import { formatDateDisplay, formatSlotLabel } from "./dates";

export type ScriptKind = "devanagari" | "tamil" | "latin" | "other";

export interface LanguageDetectionResult {
  language: SupportedLanguage;
  confident: boolean;
  script: ScriptKind;
}

const DEVANAGARI_RE = /[\u0900-\u097F]/g;
const TAMIL_RE = /[\u0B80-\u0BFF]/g;
const LATIN_WORD_RE = /[a-zA-Z]+/g;
const AWB_LIKE_RE = /^(?:[A-Z]{2,6}[-_]?\d{4,}|\d{5,}|[A-Z0-9]{8,})$/i;
const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;
const URL_ONLY_RE = /^https?:\/\/\S+$/i;

// Bare/ambiguous tokens that MUST NOT flip conversation language on their own
const AMBIGUOUS_TOKENS = new Set([
  "yes",
  "y",
  "yep",
  "yup",
  "yeah",
  "yea",
  "no",
  "n",
  "nope",
  "nah",
  "ok",
  "okay",
  "k",
  "kk",
  "hmm",
  "hm",
  "haan",
  "han",
  "ha",
  "h",
  "nahi",
  "nhi",
  "na",
  "sari",
  "seri",
  "aam",
  "aama",
  "illa",
  "illai",
  "ji",
  "done",
  "sure",
  "confirm",
  "confirmed",
  "thanks",
  "thank",
  "thx",
  "ty",
  "stop",
  "cancel",
  "edit",
  "skip",
  "hi",
  "hey",
  "hello",
  "good",
  "fine",
  "great",
  "cool",
  "nice",
  "please",
  "pls",
  "plz",
  "bhai",
  "bro",
  "sir",
  "madam",
  "mam",
  "1",
  "2",
  "3",
  "4",
  "5",
  "0",
  "हाँ",
  "हां",
  "हा",
  "जी",
  "ठीक",
  "ओके",
  "ஆம்",
  "சரி",
  "ஓகே",
]);

// High-signal Roman-script Hindi / Hinglish markers (avoid English collisions like me/is/no/hi/on/to)
const STRONG_HINGLISH_MARKERS = new Set([
  "aaj",
  "kal",
  "parso",
  "parson",
  "subah",
  "dopahar",
  "dopaher",
  "shaam",
  "sham",
  "raat",
  "baje",
  "hai",
  "hain",
  "hoon",
  "hun",
  "hoga",
  "hogi",
  "honge",
  "tha",
  "thi",
  "the",
  "nahi",
  "nahin",
  "nhi",
  "mat",
  "bhejo",
  "bhej",
  "bhejna",
  "bhejiye",
  "bhejde",
  "bhejdo",
  "karo",
  "kardo",
  "karna",
  "karni",
  "kijiye",
  "karwao",
  "karwa",
  "chahiye",
  "chaiye",
  "chahie",
  "chahiy",
  "mujhe",
  "mujhko",
  "mere",
  "meri",
  "mera",
  "humara",
  "hamara",
  "apna",
  "apne",
  "wapas",
  "vapas",
  "paas",
  "pas",
  "samne",
  "saamne",
  "piche",
  "peeche",
  "bagal",
  "pata",
  "ghar",
  "dukan",
  "dokan",
  "gali",
  "makan",
  "kamra",
  "samay",
  "waqt",
  "kya",
  "kyu",
  "kyun",
  "kab",
  "kahan",
  "kaise",
  "kidhar",
  "kitna",
  "kitne",
  "abhi",
  "baad",
  "pehle",
  "pahle",
  "phir",
  "fir",
  "band",
  "ruko",
  "rukiye",
  "dekho",
  "suno",
  "batao",
  "bataiye",
  "bhaiya",
  "didi",
  "yaar",
  "theek",
  "thik",
  "sahi",
  "galat",
  "badlo",
  "badalna",
  "badal",
  "dobara",
  "dubara",
  "paisa",
  "paise",
  "nakad",
  "udhar",
  "lelo",
  "lena",
  "dena",
  "dedo",
  "dega",
  "mila",
  "mil",
  "milega",
  "aaya",
  "aayi",
  "aayega",
  "aana",
  "jao",
  "jana",
  "gaya",
  "gayi",
  "gaye",
  "kiya",
  "kiye",
  "karenge",
  "karen",
  "wala",
  "wali",
  "wale",
  "bahut",
  "bohot",
  "thoda",
  "zyada",
  "jyada",
  "poora",
  "naya",
  "nayi",
  "purana",
  "raha",
  "rahi",
  "rahe",
  "lekin",
  "magar",
  "agar",
  "toh",
  "koi",
  "kuch",
  "sab",
  "yahan",
  "wahan",
  "idhar",
  "udhar",
  "mangwaya",
  "rakh",
  "rakhna",
  "bhi",
  "sirf",
  "jaise",
  "jisko",
  "uska",
  "unki",
  "unka",
  "apko",
  "aapko",
  "aap",
  "tum",
  "main",
  "maine",
  "hum",
  "humne",
  "kholo",
  "pahunchega",
  "pahunch",
  "likha",
  "likho",
]);

const WEAK_HINGLISH_MARKERS = new Set([
  "ko",
  "ke",
  "ka",
  "ki",
  "se",
  "mein",
  "par",
  "pe",
  "tak",
  "liye",
  "ne",
  "saath",
  "sath",
  "diya",
  "diye",
  "rakho",
  "lagao",
  "laga",
  "rasta",
  "chowk",
  "mandi",
  "mandir",
  "masjid",
  "bhavan",
  "niwas",
  "kunj",
  "nagar",
]);

const HINGLISH_BIGRAMS = [
  "order nahi",
  "mat bhejo",
  "band karo",
  "kar do",
  "bhej do",
  "de do",
  "le lo",
  "le jao",
  "nahi chahiye",
  "nhi chahiye",
  "wapas le",
  "vapas le",
  "ke paas",
  "ke samne",
  "ke piche",
  "sahi hai",
  "theek hai",
  "thik hai",
  "cash nahi",
  "cash nhi",
  "ghar par",
  "kal subah",
  "aaj shaam",
  "kal shaam",
  "kab aayega",
  "kitna hai",
  "nhi mila",
  "nahi mila",
  "nhi kiya",
  "nahi kiya",
  "link bhejo",
  "call karo",
  "msg mat",
  "message mat",
  "baat karni",
  "baat karo",
  "pata badal",
  "address badal",
];

const SUBSTANTIVE_ENGLISH_WORDS = new Set([
  "the",
  "is",
  "are",
  "was",
  "were",
  "will",
  "would",
  "can",
  "could",
  "should",
  "please",
  "deliver",
  "delivery",
  "delivered",
  "reschedule",
  "reattempt",
  "tomorrow",
  "today",
  "morning",
  "afternoon",
  "evening",
  "night",
  "next",
  "week",
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
  "sunday",
  "address",
  "landmark",
  "pincode",
  "pin",
  "flat",
  "house",
  "street",
  "road",
  "near",
  "opposite",
  "behind",
  "building",
  "floor",
  "apartment",
  "change",
  "update",
  "wrong",
  "correct",
  "send",
  "back",
  "return",
  "refuse",
  "cancel",
  "order",
  "ordered",
  "never",
  "didn",
  "did",
  "not",
  "don",
  "want",
  "need",
  "have",
  "had",
  "cash",
  "online",
  "prepaid",
  "payment",
  "pay",
  "link",
  "upi",
  "card",
  "refund",
  "discount",
  "coupon",
  "free",
  "waiver",
  "compensation",
  "human",
  "agent",
  "support",
  "manager",
  "representative",
  "executive",
  "speak",
  "talk",
  "call",
  "unsubscribe",
  "messages",
  "message",
  "parcel",
  "package",
  "shipment",
  "courier",
  "status",
  "when",
  "where",
  "what",
  "why",
  "how",
  "this",
  "that",
  "with",
  "from",
  "available",
  "home",
  "office",
  "after",
  "before",
  "later",
  "again",
  "already",
  "received",
  "my",
  "your",
  "our",
  "it",
  "me",
  "you",
]);

function stripNoise(text: string): string {
  return text
    .replace(/[\p{Emoji_Presentation}\p{Extended_Pictographic}]/gu, " ")
    .replace(/[.,!?;:'"()[\]{}<>|\\/`~@#$%^&*_+=–—-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function normalizePreferredLanguage(
  raw: string | null | undefined
): SupportedLanguage | null {
  if (!raw) return null;
  const v = raw.trim().toLowerCase();
  if (v === "en" || v === "english") return "en";
  if (v === "hinglish" || v === "hi-en" || v === "roman-hindi") return "hinglish";
  if (v === "hi" || v === "hindi" || v === "hi-in") return "hi";
  if (v === "ta" || v === "tamil" || v === "ta-in") return "ta";
  return null;
}

export function resolveEffectiveLanguage(
  manual: LanguagePreference,
  detected: SupportedLanguage
): SupportedLanguage {
  return manual === "auto" ? detected : manual;
}

/**
 * Detects language strictly from script and general linguistic markers.
 * Returns confident: false on ambiguous inputs (bare yes/no/ok/haan/sari/1/2,
 * AWBs, 6-digit PINs, dates, emojis, punctuation) and preserves fallback.
 */
export function detectLanguageFromText(
  text: string,
  fallback: SupportedLanguage = "en"
): LanguageDetectionResult {
  const raw = (text ?? "").trim();
  if (!raw) {
    return { language: fallback, confident: false, script: "other" };
  }

  if (URL_ONLY_RE.test(raw) || DATE_ONLY_RE.test(raw) || AWB_LIKE_RE.test(raw)) {
    return { language: fallback, confident: false, script: "other" };
  }

  const cleaned = stripNoise(raw);
  if (!cleaned) {
    return { language: fallback, confident: false, script: "other" };
  }

  // Pure numeric / PIN / short code
  if (/^[\d\s]+$/.test(cleaned)) {
    return { language: fallback, confident: false, script: "other" };
  }

  // Check single-token ambiguous replies first (even in Indic scripts)
  const lowerCleaned = cleaned.toLowerCase();
  if (AMBIGUOUS_TOKENS.has(lowerCleaned)) {
    const hasDev = DEVANAGARI_RE.test(cleaned);
    DEVANAGARI_RE.lastIndex = 0;
    const hasTam = TAMIL_RE.test(cleaned);
    TAMIL_RE.lastIndex = 0;
    return {
      language: fallback,
      confident: false,
      script: hasDev ? "devanagari" : hasTam ? "tamil" : "latin",
    };
  }

  // Check Indic scripts
  const devMatches = cleaned.match(DEVANAGARI_RE) ?? [];
  const tamMatches = cleaned.match(TAMIL_RE) ?? [];

  if (tamMatches.length >= 2 && tamMatches.length >= devMatches.length) {
    return { language: "ta", confident: true, script: "tamil" };
  }
  if (devMatches.length >= 2) {
    return { language: "hi", confident: true, script: "devanagari" };
  }

  // Latin script analysis
  const words = (lowerCleaned.match(LATIN_WORD_RE) ?? []).filter(Boolean);
  if (words.length === 0) {
    return { language: fallback, confident: false, script: "other" };
  }

  // Single short ambiguous word -> keep fallback
  if (words.length === 1 && AMBIGUOUS_TOKENS.has(words[0])) {
    return { language: fallback, confident: false, script: "latin" };
  }

  // Count Hinglish bigrams and markers
  let strongHinglish = 0;
  let weakHinglish = 0;
  let englishCount = 0;

  for (const bg of HINGLISH_BIGRAMS) {
    if (lowerCleaned.includes(bg)) {
      strongHinglish += 2;
    }
  }

  for (const w of words) {
    if (STRONG_HINGLISH_MARKERS.has(w)) {
      strongHinglish += 1;
    } else if (WEAK_HINGLISH_MARKERS.has(w)) {
      weakHinglish += 1;
    }
    if (SUBSTANTIVE_ENGLISH_WORDS.has(w)) {
      englishCount += 1;
    }
  }

  if (strongHinglish >= 1 && !(words.length === 1 && words[0] === "pas")) {
    // Watch out for pure English sentences that contain "main" ("Main Road", "Main Street")
    // or "the" (definite article in English, NOT Hindi past-tense plural "the"!)
    const filteredStrong = words.filter((w) => {
      if (w === "the" && englishCount >= 2) return false;
      if (
        w === "main" &&
        (lowerCleaned.includes("main road") ||
          lowerCleaned.includes("main street") ||
          lowerCleaned.includes("main gate") ||
          lowerCleaned.includes("main cross") ||
          lowerCleaned.includes("main market"))
      ) {
        return false;
      }
      return STRONG_HINGLISH_MARKERS.has(w);
    }).length;
    const bigramHit = HINGLISH_BIGRAMS.some((bg) => lowerCleaned.includes(bg));

    if (bigramHit || filteredStrong >= 1) {
      // Avoid flipping if it's a single weak collision like "the" with English
      if (bigramHit || filteredStrong >= 1) {
        return { language: "hinglish", confident: true, script: "latin" };
      }
    }
  }

  if (weakHinglish >= 2) {
    return { language: "hinglish", confident: true, script: "latin" };
  }

  // Substantive English: >= 2 recognized English words, or 1 unambiguous long English action word
  const SINGLE_CLEAR_ENGLISH = new Set([
    "reschedule",
    "reattempt",
    "tomorrow",
    "morning",
    "afternoon",
    "evening",
    "address",
    "landmark",
    "pincode",
    "prepaid",
    "payment",
    "refund",
    "discount",
    "delivery",
    "delivered",
    "unsubscribe",
    "available",
    "parcel",
    "package",
    "shipment",
    "courier",
  ]);
  if (
    englishCount >= 2 ||
    (words.length === 1 && SINGLE_CLEAR_ENGLISH.has(words[0]))
  ) {
    return { language: "en", confident: true, script: "latin" };
  }

  return { language: fallback, confident: false, script: "latin" };
}

// --- Localized Copy Dictionary (EN / Hinglish / HI / TA) ---

export function getReasonSummary(
  reasonCode: NdrReasonCode,
  lang: SupportedLanguage
): string {
  const table: Record<SupportedLanguage, Record<string, string>> = {
    en: {
      CUSTOMER_NOT_REACHABLE: "the courier could not reach you",
      ADDRESS_ISSUE: "the courier could not locate the address",
      FUTURE_DELIVERY_REQUESTED: "you requested delivery on another date",
      CUSTOMER_REFUSED: "the delivery was declined at the doorstep",
      COD_NOT_READY: "cash was not ready at the time of delivery",
      default: "the delivery attempt could not be completed",
    },
    hinglish: {
      CUSTOMER_NOT_REACHABLE: "courier aapko call par reach nahi kar paaye",
      ADDRESS_ISSUE: "courier ko address dhundhne mein dikkat aayi",
      FUTURE_DELIVERY_REQUESTED: "aapne kisi aur din delivery maangi thi",
      CUSTOMER_REFUSED: "doorstep par delivery lene se mana hua tha",
      COD_NOT_READY: "delivery ke time cash ready nahi tha",
      default: "pichhli delivery attempt complete nahi ho paayi",
    },
    hi: {
      CUSTOMER_NOT_REACHABLE: "कूरियर आपसे संपर्क नहीं कर पाए",
      ADDRESS_ISSUE: "कूरियर को पता ढूंढने में परेशानी हुई",
      FUTURE_DELIVERY_REQUESTED: "आपने किसी अन्य दिन डिलीवरी का अनुरोध किया था",
      CUSTOMER_REFUSED: "दरवाज़े पर डिलीवरी स्वीकार नहीं की गई",
      COD_NOT_READY: "डिलीवरी के समय नकद राशि तैयार नहीं थी",
      default: "पिछली डिलीवरी पूरी नहीं हो पाई",
    },
    ta: {
      CUSTOMER_NOT_REACHABLE: "கூரியர் உங்களைத் தொடர்பு கொள்ள முடியவில்லை",
      ADDRESS_ISSUE: "கூரியரால் முகவரியைக் கண்டுபிடிக்க முடியவில்லை",
      FUTURE_DELIVERY_REQUESTED: "மற்றொரு தேதியில் டெலிவரி கேட்டிருந்தீர்கள்",
      CUSTOMER_REFUSED: "டெலிவரி ஏற்கப்படவில்லை",
      COD_NOT_READY: "டெலிவரி நேரத்தில் பணம் தயாராக இல்லை",
      default: "கடந்த டெலிவரி முயற்சி நிறைவடையவில்லை",
    },
  };
  return table[lang][reasonCode] ?? table[lang].default;
}

export function formatActionName(
  actionType: TmsActionType,
  lang: SupportedLanguage
): string {
  const names: Record<SupportedLanguage, Record<TmsActionType, string>> = {
    en: {
      reattempt: "Re-attempt delivery",
      address: "Address update",
      payment_mode: "Switch to prepaid",
      rto: "Return to origin (RTO)",
      opt_out: "Opt out",
    },
    hinglish: {
      reattempt: "Dobara delivery schedule",
      address: "Address update",
      payment_mode: "Prepaid online payment",
      rto: "Return to origin (RTO)",
      opt_out: "Messages band (opt-out)",
    },
    hi: {
      reattempt: "दोबारा डिलीवरी",
      address: "पता अपडेट",
      payment_mode: "प्रीपेड ऑनलाइन भुगतान",
      rto: "ऑर्डर वापसी (RTO)",
      opt_out: "मैसेज बंद (opt-out)",
    },
    ta: {
      reattempt: "மறு டெலிவரி",
      address: "முகவரி புதுப்பிப்பு",
      payment_mode: "ஆன்லைன் முன்பணம் (Prepaid)",
      rto: "திரும்ப அனுப்புதல் (RTO)",
      opt_out: "மெசேஜ் நிறுத்தம் (opt-out)",
    },
  };
  return names[lang][actionType];
}

function getTonePrefix(
  tone: BrandSettings["tone"] | undefined,
  lang: SupportedLanguage,
  brand: string
): string {
  if (tone === "formal") {
    const f: Record<SupportedLanguage, string> = {
      en: `Dear customer, this is an update from ${brand}.`,
      hinglish: `Namaskar, yeh ${brand} ki taraf se update hai.`,
      hi: `नमस्कार, यह ${brand} की ओर से अपडेट है।`,
      ta: `வணக்கம், இது ${brand} சார்பான அறிவிப்பு.`,
    };
    return f[lang];
  }
  if (tone === "concise") {
    return `${brand}:`;
  }
  const w: Record<SupportedLanguage, string> = {
    en: `Hi! This is the delivery desk for ${brand}.`,
    hinglish: `Namaste! Main ${brand} ke delivery desk se baat kar raha hoon.`,
    hi: `नमस्ते! मैं ${brand} के डिलीवरी डेस्क से बोल रहा हूँ।`,
    ta: `வணக்கம்! ${brand} டெலிவரி உதவி மையத்திலிருந்து தொடர்பு கொள்கிறோம்.`,
  };
  return w[lang];
}

function codClause(shipment: SafeShipmentView, lang: SupportedLanguage): string {
  if (shipment.payment_mode.toUpperCase() !== "COD" || shipment.cod_amount <= 0) {
    return "";
  }
  const amt = `₹${Math.round(shipment.cod_amount)}`;
  const map: Record<SupportedLanguage, string> = {
    en: ` (COD ${amt})`,
    hinglish: ` (COD ${amt})`,
    hi: ` (COD ${amt})`,
    ta: ` (COD ${amt})`,
  };
  return map[lang];
}

function formatAddressCompact(addr: {
  line1: string;
  landmark?: string;
  city: string;
  pincode: string;
}): string {
  const parts = [addr.line1];
  if (addr.landmark) parts.push(addr.landmark);
  if (addr.city) parts.push(addr.city);
  if (addr.pincode) parts.push(addr.pincode);
  return parts.filter(Boolean).join(", ");
}

export function formatOpeningMessage(
  lang: SupportedLanguage,
  shipment: SafeShipmentView,
  dates: AvailableDateOption[],
  tone?: BrandSettings["tone"]
): string {
  const prefix = getTonePrefix(tone, lang, shipment.brand);
  const reason = getReasonSummary(shipment.reason_code, lang);
  const dateList = dates.map((d) => d.label).join(" / ");
  const cod = codClause(shipment, lang);
  const pin = shipment.address_pincode;

  if (shipment.reason_code === "ADDRESS_ISSUE") {
    const map: Record<SupportedLanguage, string> = {
      en: `${prefix} Delivery for ${shipment.awb}${cod} could not be completed because ${reason} (PIN ${pin}). Could you share your updated house/flat line, landmark, and 6-digit PIN code? Reply STOP anytime to opt out.`,
      hinglish: `${prefix} ${shipment.awb}${cod} ki delivery complete nahi hui kyunki ${reason} (PIN ${pin}). Kripya apna sahi house/flat line, landmark aur 6-digit PIN code bhejein. Messages band karne ke liye STOP likhein.`,
      hi: `${prefix} ${shipment.awb}${cod} की डिलीवरी पूरी नहीं हो पाई क्योंकि ${reason} (PIN ${pin})। कृपया अपना सही मकान/फ्लैट पता, लैंडमार्क और 6-अंकों का PIN कोड भेजें। मैसेज बंद करने के लिए STOP लिखें।`,
      ta: `${prefix} ${shipment.awb}${cod} டெலிவரி முடியவில்லை, காரணம் ${reason} (PIN ${pin}). தயவுசெய்து உங்கள் வீட்டு/ஃப்ளாட் முகவரி, அடையாள இடம் (landmark) மற்றும் 6 இலக்க PIN குறியீட்டைப் பகிரவும். நிறுத்த STOP என அனுப்பவும்.`,
    };
    return map[lang];
  }

  if (shipment.reason_code === "COD_NOT_READY") {
    const map: Record<SupportedLanguage, string> = {
      en: `${prefix} Delivery for ${shipment.awb}${cod} was paused because ${reason}. Would you like a prepaid online payment link, or should we re-attempt on ${dateList}? Reply STOP anytime to opt out.`,
      hinglish: `${prefix} ${shipment.awb}${cod} ki delivery ruk gayi kyunki ${reason}. Kya aapko online prepaid payment link chahiye, ya hum ${dateList} ko dobara attempt karein? STOP likhkar opt-out kar sakte hain.`,
      hi: `${prefix} ${shipment.awb}${cod} की डिलीवरी रुक गई क्योंकि ${reason}। क्या आप ऑनलाइन प्रीपेड भुगतान लिंक लेना चाहेंगे, या हम ${dateList} को दोबारा प्रयास करें? बंद करने के लिए STOP लिखें।`,
      ta: `${prefix} ${shipment.awb}${cod} டெலிவரி நிறுத்தப்பட்டது, காரணம் ${reason}. ஆன்லைன் முன்பண (Prepaid) லிங்க் வேண்டுமா, அல்லது ${dateList} அன்று மறு முயற்சி செய்யவா? நிறுத்த STOP என அனுப்பவும்.`,
    };
    return map[lang];
  }

  if (shipment.reason_code === "CUSTOMER_REFUSED") {
    const map: Record<SupportedLanguage, string> = {
      en: `${prefix} We noted for ${shipment.awb}${cod} that ${reason}. Would you like to re-attempt on another day (${dateList}), switch to online payment, or confirm returning the parcel (RTO)? Reply STOP anytime to opt out.`,
      hinglish: `${prefix} ${shipment.awb}${cod} ke liye update mila ki ${reason}. Kya aap kisi aur din (${dateList}) dobara delivery chahte hain, online pay karna chahte hain, ya parcel return (RTO) confirm karein? STOP likhkar opt-out kar sakte hain.`,
      hi: `${prefix} ${shipment.awb}${cod} के लिए अपडेट मिला कि ${reason}। क्या आप किसी अन्य दिन (${dateList}) दोबारा डिलीवरी चाहते हैं, ऑनलाइन भुगतान करना चाहते हैं, या पार्सल वापसी (RTO) कन्फर्म करें? बंद करने के लिए STOP लिखें।`,
      ta: `${prefix} ${shipment.awb}${cod} குறித்து ${reason} என தகவல் கிடைத்தது. வேறு நாளில் (${dateList}) மறு டெலிவரி வேண்டுமா, ஆன்லைனில் செலுத்தவா, அல்லது திரும்ப அனுப்ப (RTO) உறுதிப்படுத்தவா? நிறுத்த STOP என அனுப்பவும்.`,
    };
    return map[lang];
  }

  const map: Record<SupportedLanguage, string> = {
    en: `${prefix} Delivery for ${shipment.awb}${cod} could not be completed because ${reason}. When should we re-attempt? Available dates: ${dateList} (morning, afternoon, or evening). You can also update your address. Reply STOP anytime to opt out.`,
    hinglish: `${prefix} ${shipment.awb}${cod} ki delivery complete nahi hui kyunki ${reason}. Hum kab dobara attempt karein? Available dates: ${dateList} (subah, dopahar ya shaam). Aap address bhi update kar sakte hain. STOP likhkar opt-out kar sakte hain.`,
    hi: `${prefix} ${shipment.awb}${cod} की डिलीवरी पूरी नहीं हो पाई क्योंकि ${reason}। हम कब दोबारा प्रयास करें? उपलब्ध तारीखें: ${dateList} (सुबह, दोपहर या शाम)। आप पता भी अपडेट कर सकते हैं। मैसेज बंद करने के लिए STOP लिखें।`,
    ta: `${prefix} ${shipment.awb}${cod} டெலிவரி முடியவில்லை, காரணம் ${reason}. எப்போது மறு முயற்சி செய்யலாம்? கிடைக்கும் தேதிகள்: ${dateList} (காலை, மதியம் அல்லது மாலை). முகவரியையும் மாற்றலாம். நிறுத்த STOP என அனுப்பவும்.`,
  };
  return map[lang];
}

export function formatSlotPrompt(
  lang: SupportedLanguage,
  dates: AvailableDateOption[],
  chosenDate?: string
): string {
  const dateList = dates.map((d) => d.label).join(" / ");
  if (chosenDate) {
    const label = formatDateDisplay(chosenDate, lang);
    const map: Record<SupportedLanguage, string> = {
      en: `Got it — ${label}. Which slot works best: Morning (9-12), Afternoon (12-4), or Evening (4-8)?`,
      hinglish: `Samajh gaya — ${label}. Kaunsa slot theek rahega: Subah (9-12), Dopahar (12-4), ya Shaam (4-8)?`,
      hi: `ठीक है — ${label}। कौन-सा स्लॉट बेहतर रहेगा: सुबह (9-12), दोपहर (12-4), या शाम (4-8)?`,
      ta: `சரி — ${label}. எந்த நேரம் வசதியாக இருக்கும்: காலை (9-12), மதியம் (12-4), அல்லது மாலை (4-8)?`,
    };
    return map[lang];
  }
  const map: Record<SupportedLanguage, string> = {
    en: `Please choose a date (${dateList}) and slot (Morning, Afternoon, or Evening). Sundays are excluded.`,
    hinglish: `Kripya ek date (${dateList}) aur slot (Subah, Dopahar, ya Shaam) chuniye. Sunday delivery nahi hoti.`,
    hi: `कृपया एक तारीख (${dateList}) और स्लॉट (सुबह, दोपहर या शाम) चुनें। रविवार को डिलीवरी उपलब्ध नहीं है।`,
    ta: `தயவுசெய்து ஒரு தேதி (${dateList}) மற்றும் நேரம் (காலை, மதியம், மாலை) தேர்ந்தெடுக்கவும். ஞாயிறு டெலிவரி இல்லை.`,
  };
  return map[lang];
}

export function formatDateValidationError(
  lang: SupportedLanguage,
  reason: "format" | "past" | "sunday" | "too_far",
  dates: AvailableDateOption[]
): string {
  const dateList = dates.map((d) => d.label).join(" / ");
  if (reason === "sunday") {
    const map: Record<SupportedLanguage, string> = {
      en: `We cannot schedule deliveries on Sunday. Please pick one of: ${dateList}.`,
      hinglish: `Sunday ko delivery schedule nahi ho sakti. Kripya inmein se chuniye: ${dateList}.`,
      hi: `रविवार को डिलीवरी शेड्यूल नहीं की जा सकती। कृपया इनमें से चुनें: ${dateList}।`,
      ta: `ஞாயிற்றுக்கிழமைகளில் டெலிவரி திட்டமிட இயலாது. தயவுசெய்து இவற்றில் ஒன்றைத் தேர்ந்தெடுக்கவும்: ${dateList}.`,
    };
    return map[lang];
  }
  if (reason === "too_far") {
    const map: Record<SupportedLanguage, string> = {
      en: `We can only schedule within the next 3 days (excluding Sunday). Available dates: ${dateList}.`,
      hinglish: `Hum sirf agle 3 din ke andar (Sunday chhodkar) schedule kar sakte hain. Available dates: ${dateList}.`,
      hi: `हम केवल अगले 3 दिनों के भीतर (रविवार छोड़कर) शेड्यूल कर सकते हैं। उपलब्ध तारीखें: ${dateList}।`,
      ta: `அடுத்த 3 நாட்களுக்குள் மட்டுமே (ஞாயிறு தவிர) திட்டமிட முடியும். கிடைக்கும் தேதிகள்: ${dateList}.`,
    };
    return map[lang];
  }
  if (reason === "past") {
    const map: Record<SupportedLanguage, string> = {
      en: `That date has already passed. Please choose from: ${dateList}.`,
      hinglish: `Yeh date nikal chuki hai. Kripya inmein se chuniye: ${dateList}.`,
      hi: `यह तारीख निकल चुकी है। कृपया इनमें से चुनें: ${dateList}।`,
      ta: `அந்தத் தேதி கடந்துவிட்டது. தயவுசெய்து இவற்றில் ஒன்றைத் தேர்ந்தெடுக்கவும்: ${dateList}.`,
    };
    return map[lang];
  }
  const map: Record<SupportedLanguage, string> = {
    en: `I couldn't recognize that date. Please pick from: ${dateList}.`,
    hinglish: `Date samajh nahi aayi. Kripya inmein se chuniye: ${dateList}.`,
    hi: `तारीख समझ नहीं आई। कृपया इनमें से चुनें: ${dateList}।`,
    ta: `அந்தத் தேதியைப் புரிந்துகொள்ள முடியவில்லை. தயவுசெய்து இவற்றில் ஒன்றைத் தேர்ந்தெடுக்கவும்: ${dateList}.`,
  };
  return map[lang];
}

export function formatAddressPrompt(
  lang: SupportedLanguage,
  shipment: SafeShipmentView,
  missing?: string
): string {
  const current = formatAddressCompact({
    line1: shipment.address_line1,
    landmark: shipment.address_landmark,
    city: shipment.address_city,
    pincode: shipment.address_pincode,
  });
  const hint: Record<SupportedLanguage, string> = {
    en: missing
      ? `Please also share your ${missing} so I can check serviceability.`
      : `Please share your updated house/flat line, landmark, city, and 6-digit PIN code. Current: ${current}.`,
    hinglish: missing
      ? `Kripya apna ${missing} bhi bhejein taaki hum serviceability check kar sakein.`
      : `Kripya updated house/flat line, landmark, city aur 6-digit PIN code bhejein. Abhi ka address: ${current}.`,
    hi: missing
      ? `कृपया अपना ${missing} भी भेजें ताकि हम सर्विस उपलब्धता जांच सकें।`
      : `कृपया नया मकान/फ्लैट पता, लैंडमार्क, शहर और 6-अंकों का PIN कोड भेजें। वर्तमान पता: ${current}।`,
    ta: missing
      ? `சேவை கிடைப்பதைச் சரிபார்க்க உங்கள் ${missing} விவரத்தையும் பகிரவும்.`
      : `தயவுசெய்து புதிய வீட்டு/ஃப்ளாட் முகவரி, அடையாள இடம், நகரம் மற்றும் 6 இலக்க PIN குறியீட்டைப் பகிரவும். தற்போதைய முகவரி: ${current}.`,
  };
  return hint[lang];
}

export function formatPinError(
  lang: SupportedLanguage,
  pincode: string,
  reason: "format" | "unserviceable" | "error"
): string {
  if (reason === "format") {
    const map: Record<SupportedLanguage, string> = {
      en: `PIN code "${pincode}" does not look valid. Please enter a 6-digit Indian PIN code (e.g., 560038).`,
      hinglish: `PIN code "${pincode}" valid nahi lag raha. Kripya sahi 6-digit PIN code bhejein (jaise 560038).`,
      hi: `PIN कोड "${pincode}" सही नहीं है। कृपया 6-अंकों का सही PIN कोड भेजें (जैसे 560038)।`,
      ta: `PIN குறியீடு "${pincode}" தவறாக உள்ளது. சரியான 6 இலக்க PIN குறியீட்டைப் பகிரவும் (எ.கா., 560038).`,
    };
    return map[lang];
  }
  if (reason === "unserviceable") {
    const map: Record<SupportedLanguage, string> = {
      en: `Sorry, PIN code ${pincode} is currently not serviceable for delivery. Please share a different serviceable PIN code or ask for a human agent.`,
      hinglish: `Maaf kijiye, PIN code ${pincode} abhi serviceable nahi hai. Kripya koi dusra serviceable PIN code share karein ya human agent se baat karein.`,
      hi: `क्षमा करें, PIN कोड ${pincode} अभी हमारे डिलीवरी क्षेत्र में उपलब्ध नहीं है। कृपया कोई अन्य PIN कोड दें या हमारी टीम से सहायता लें।`,
      ta: `மன்னிக்கவும், PIN குறியீடு ${pincode} தற்போது டெலிவரிக்குச் சேவை செய்யப்படவில்லை. வேறு PIN குறியீட்டைப் பகிரவும் அல்லது உதவிக்குழுவைத் தொடர்பு கொள்ளவும்.`,
    };
    return map[lang];
  }
  const map: Record<SupportedLanguage, string> = {
    en: `I could not verify PIN code ${pincode} right now due to a service issue. Please try again in a moment.`,
    hinglish: `Abhi technical problem ki wajah se PIN ${pincode} verify nahi ho paaya. Thodi der baad try karein.`,
    hi: `तकनीकी समस्या के कारण अभी PIN ${pincode} सत्यापित नहीं हो पाया। कृपया थोड़ी देर बाद प्रयास करें।`,
    ta: `தொழில்நுட்பக் காரணத்தால் இப்போது PIN ${pincode} சரிபார்க்க முடியவில்லை. சிறிது நேரம் கழித்து மீண்டும் முயற்சிக்கவும்.`,
  };
  return map[lang];
}

export function formatConfirmationSummary(
  lang: SupportedLanguage,
  actionType: TmsActionType,
  payload: Record<string, unknown>,
  shipment: SafeShipmentView,
  now?: Date | number | string
): string {
  const awb = shipment.awb;
  if (actionType === "reattempt") {
    const dateStr = String(payload.date ?? "");
    const slot = String(payload.slot ?? "morning") as DeliverySlot;
    const dateDisp = formatDateDisplay(dateStr, lang, now);
    const slotDisp = formatSlotLabel(slot, lang);
    const map: Record<SupportedLanguage, string> = {
      en: `Please confirm: Re-attempt ${awb} on ${dateDisp}, ${slotDisp}. Reply Confirm / Yes to submit, Edit to change, or Cancel.`,
      hinglish: `Kripya confirm karein: ${awb} ki dobara delivery ${dateDisp}, ${slotDisp}. Confirm karne ke liye Yes/Haan likhein, badalne ke liye Edit, ya Cancel.`,
      hi: `कृपया पुष्टि करें: ${awb} की दोबारा डिलीवरी ${dateDisp}, ${slotDisp}। आगे बढ़ाने के लिए हाँ/Confirm, बदलने के लिए Edit, या Cancel लिखें।`,
      ta: `தயவுசெய்து உறுதிப்படுத்தவும்: ${awb} மறு டெலிவரி ${dateDisp}, ${slotDisp}. சமர்ப்பிக்க ஆம்/Confirm, மாற்ற Edit, அல்லது Cancel என அனுப்பவும்.`,
    };
    return map[lang];
  }

  if (actionType === "address") {
    const full = formatAddressCompact({
      line1: String(payload.line1 ?? ""),
      landmark: String(payload.landmark ?? ""),
      city: String(payload.city ?? ""),
      pincode: String(payload.pincode ?? ""),
    });
    const map: Record<SupportedLanguage, string> = {
      en: `Please confirm address update for ${awb} (PIN verified serviceable): ${full}. Reply Confirm / Yes to submit, Edit to change, or Cancel.`,
      hinglish: `Kripya ${awb} ka naya address confirm karein (PIN serviceable hai): ${full}. Submit karne ke liye Yes/Haan likhein, badalne ke liye Edit, ya Cancel.`,
      hi: `कृपया ${awb} के लिए नया पता पुष्टि करें (PIN उपलब्ध है): ${full}। आगे बढ़ाने के लिए हाँ/Confirm, बदलने के लिए Edit, या Cancel लिखें।`,
      ta: `தயவுசெய்து ${awb} புதிய முகவரியை உறுதிப்படுத்தவும் (PIN சேவைக்கு உட்பட்டது): ${full}. சமர்ப்பிக்க ஆம்/Confirm, மாற்ற Edit, அல்லது Cancel என அனுப்பவும்.`,
    };
    return map[lang];
  }

  if (actionType === "payment_mode") {
    const amt = shipment.cod_amount > 0 ? ` ₹${Math.round(shipment.cod_amount)}` : "";
    const map: Record<SupportedLanguage, string> = {
      en: `Please confirm switching ${awb}${amt} from COD to Prepaid online payment (a payment link will be requested). Reply Confirm / Yes or Cancel.`,
      hinglish: `Kripya confirm karein: ${awb}${amt} ko COD se Prepaid online payment mein badal dein (payment link generate hoga). Confirm ke liye Yes/Haan ya Cancel likhein.`,
      hi: `कृपया पुष्टि करें: ${awb}${amt} को COD से प्रीपेड ऑनलाइन भुगतान में बदलें (पेमेंट लिंक भेजा जाएगा)। पुष्टि के लिए हाँ/Confirm या Cancel लिखें।`,
      ta: `தயவுசெய்து உறுதிப்படுத்தவும்: ${awb}${amt} ஆர்டரை COD-இலிருந்து ஆன்லைன் Prepaid ஆக மாற்றவும் (பேமெண்ட் லிங்க் உருவாக்கப்படும்). ஆம்/Confirm அல்லது Cancel என அனுப்பவும்.`,
    };
    return map[lang];
  }

  if (actionType === "rto") {
    const reason = String(payload.reason ?? "customer_requested");
    const isNoOrder = reason === "customer_did_not_order";
    const map: Record<SupportedLanguage, string> = isNoOrder
      ? {
          en: `Understood, I will not argue — I'll note that you did not place order ${awb} (${shipment.brand}). Should I confirm returning it to the sender (RTO)? Reply Confirm / Yes or Cancel.`,
          hinglish: `Samajh gaya, main behes nahi karunga — note kar liya ki order ${awb} (${shipment.brand}) aapne place nahi kiya. Kya ise sender ko wapas (RTO) bhejne ki confirmation doon? Yes/Haan ya Cancel likhein.`,
          hi: `समझ गया, हम आपकी बात का सम्मान करते हैं — नोट कर लिया कि ऑर्डर ${awb} (${shipment.brand}) आपने नहीं किया। क्या इसे वापस भेजने (RTO) की पुष्टि करें? हाँ/Confirm या Cancel लिखें।`,
          ta: `புரிந்தது — ஆர்டர் ${awb} (${shipment.brand}) நீங்கள் செய்யவில்லை என்பதைக் குறித்துக் கொண்டேன். இதை அனுப்புநருக்குத் திரும்ப (RTO) அனுப்ப உறுதிப்படுத்தவா? ஆம்/Confirm அல்லது Cancel என அனுப்பவும்.`,
        }
      : {
          en: `Please confirm cancelling and returning ${awb} (${shipment.brand}) to origin (RTO). Reply Confirm / Yes to proceed or Cancel to keep the order.`,
          hinglish: `Kripya confirm karein: ${awb} (${shipment.brand}) ko cancel karke wapas (RTO) bhej diya jaye. Proceed ke liye Yes/Haan likhein ya order rakhne ke liye Cancel.`,
          hi: `कृपया पुष्टि करें: ${awb} (${shipment.brand}) को रद्द करके वापस (RTO) भेजा जाए। आगे बढ़ने के लिए हाँ/Confirm लिखें या ऑर्डर रखने के लिए Cancel।`,
          ta: `தயவுசெய்து உறுதிப்படுத்தவும்: ${awb} (${shipment.brand}) ஆர்டரை ரத்து செய்து திரும்ப (RTO) அனுப்பலாமா? ஆம்/Confirm அல்லது Cancel என அனுப்பவும்.`,
        };
    return map[lang];
  }

  return `Please confirm ${actionType} for ${awb}.`;
}

export function formatConfirmedSuccess(
  lang: SupportedLanguage,
  actionType: TmsActionType,
  payload: Record<string, unknown>,
  shipment: SafeShipmentView,
  now?: Date | number | string
): string {
  const awb = shipment.awb;
  if (actionType === "reattempt") {
    const dateDisp = formatDateDisplay(String(payload.date ?? ""), lang, now);
    const slotDisp = formatSlotLabel(
      String(payload.slot ?? "morning") as DeliverySlot,
      lang
    );
    const map: Record<SupportedLanguage, string> = {
      en: `Confirmed in courier system: Re-attempt for ${awb} is scheduled for ${dateDisp}, ${slotDisp}. (Scheduled — not yet delivered.)`,
      hinglish: `Courier system mein confirm ho gaya: ${awb} ki dobara delivery ${dateDisp}, ${slotDisp} ke liye schedule hai. (Scheduled hai — abhi delivered nahi hui.)`,
      hi: `कूरियर सिस्टम में पुष्टि हो गई: ${awb} की दोबारा डिलीवरी ${dateDisp}, ${slotDisp} के लिए शेड्यूल है। (शेड्यूल हुआ है — अभी डिलीवर नहीं हुआ।)`,
      ta: `கூரியர் அமைப்பில் உறுதி செய்யப்பட்டது: ${awb} மறு டெலிவரி ${dateDisp}, ${slotDisp} அன்று திட்டமிடப்பட்டுள்ளது. (திட்டமிடப்பட்டது — இன்னும் டெலிவரி ஆகவில்லை.)`,
    };
    return map[lang];
  }

  if (actionType === "address") {
    const full = formatAddressCompact({
      line1: String(payload.line1 ?? shipment.address_line1),
      landmark: String(payload.landmark ?? shipment.address_landmark),
      city: String(payload.city ?? shipment.address_city),
      pincode: String(payload.pincode ?? shipment.address_pincode),
    });
    const map: Record<SupportedLanguage, string> = {
      en: `Confirmed in courier system: Address for ${awb} has been updated to ${full}. (Updated — not yet delivered.)`,
      hinglish: `Courier system mein confirm ho gaya: ${awb} ka address update hokar ${full} ho gaya hai. (Update hua hai — abhi delivered nahi hui.)`,
      hi: `कूरियर सिस्टम में पुष्टि हो गई: ${awb} का पता अपडेट होकर ${full} हो गया है। (अपडेट हुआ है — अभी डिलीवर नहीं हुआ।)`,
      ta: `கூரியர் அமைப்பில் உறுதி செய்யப்பட்டது: ${awb} முகவரி ${full} எனப் புதுப்பிக்கப்பட்டுள்ளது. (புதுப்பிக்கப்பட்டது — இன்னும் டெலிவரி ஆகவில்லை.)`,
    };
    return map[lang];
  }

  if (actionType === "payment_mode") {
    const link = shipment.payment_link ? ` Link: ${shipment.payment_link}` : "";
    const amt = shipment.cod_amount > 0 ? ` ₹${Math.round(shipment.cod_amount)}` : "";
    const map: Record<SupportedLanguage, string> = {
      en: `Confirmed in courier system: ${awb}${amt} is switched to prepaid online payment.${link} (Scheduled — not yet delivered.)`,
      hinglish: `Courier system mein confirm ho gaya: ${awb}${amt} prepaid online payment mein badal gaya hai.${link} (Confirm hua hai — abhi delivered nahi hui.)`,
      hi: `कूरियर सिस्टम में पुष्टि हो गई: ${awb}${amt} प्रीपेड ऑनलाइन भुगतान में बदल गया है।${link} (कन्फर्म हुआ है — अभी डिलीवर नहीं हुआ।)`,
      ta: `கூரியர் அமைப்பில் உறுதி செய்யப்பட்டது: ${awb}${amt} ஆன்லைன் Prepaid ஆக மாற்றப்பட்டுள்ளது.${link} (உறுதி செய்யப்பட்டது — இன்னும் டெலிவரி ஆகவில்லை.)`,
    };
    return map[lang];
  }

  if (actionType === "rto") {
    const map: Record<SupportedLanguage, string> = {
      en: `Confirmed in courier system: Return to origin (RTO) has been recorded for ${awb}.`,
      hinglish: `Courier system mein confirm ho gaya: ${awb} ke liye return to origin (RTO) record ho gaya hai.`,
      hi: `कूरियर सिस्टम में पुष्टि हो गई: ${awb} के लिए वापसी (RTO) दर्ज कर दी गई है।`,
      ta: `கூரியர் அமைப்பில் உறுதி செய்யப்பட்டது: ${awb} ஆர்டருக்குத் திரும்ப அனுப்பும் (RTO) கோரிக்கை பதிவு செய்யப்பட்டது.`,
    };
    return map[lang];
  }

  return formatOptOutConfirmation(lang, awb);
}

export function formatPendingWrite(
  lang: SupportedLanguage,
  actionType: TmsActionType,
  awb: string
): string {
  const act = formatActionName(actionType, lang);
  const map: Record<SupportedLanguage, string> = {
    en: `Your request (${act}) for ${awb} is saved and waiting for courier system confirmation. Please do not worry — we will retry automatically and update you.`,
    hinglish: `${awb} ke liye aapki request (${act}) save ho gayi hai aur courier system confirmation pending hai. Chinta mat kijiye — hum automatically retry karenge.`,
    hi: `${awb} के लिए आपका अनुरोध (${act}) सहेजा गया है और कूरियर सिस्टम की पुष्टि लंबित है। हम स्वतः पुनः प्रयास करेंगे।`,
    ta: `${awb} க்கான உங்கள் கோரிக்கை (${act}) சேமிக்கப்பட்டுள்ளது; கூரியர் அமைப்பின் உறுதிப்பாடு நிலுவையில் உள்ளது. தானாக மீண்டும் முயற்சி செய்வோம்.`,
  };
  return map[lang];
}

export function formatWriteError(
  lang: SupportedLanguage,
  actionType: TmsActionType,
  awb: string,
  permanent: boolean
): string {
  const act = formatActionName(actionType, lang);
  if (permanent) {
    const map: Record<SupportedLanguage, string> = {
      en: `Sorry, the courier system rejected the ${act} request for ${awb}. I am flagging this for our human delivery desk to help you.`,
      hinglish: `Maaf kijiye, courier system ne ${awb} ke liye ${act} reject kar diya. Maine ise hamari human delivery team ko handoff kar diya hai.`,
      hi: `क्षमा करें, कूरियर सिस्टम ने ${awb} के लिए ${act} अस्वीकार कर दिया। मैंने इसे हमारी सपोर्ट टीम को भेज दिया है।`,
      ta: `மன்னிக்கவும், ${awb} க்கான ${act} கோரிக்கையை கூரியர் அமைப்பு நிராகரித்தது. எங்கள் மனித உதவிக்குழுவிற்கு மாற்றியுள்ளேன்.`,
    };
    return map[lang];
  }
  return formatPendingWrite(lang, actionType, awb);
}

export function formatOptOutConfirmation(
  lang: SupportedLanguage,
  awb: string
): string {
  const map: Record<SupportedLanguage, string> = {
    en: `You have been opted out of further automated messages for ${awb}. We will not message you again.`,
    hinglish: `Aapko ${awb} ke automated messages se opt-out kar diya gaya hai. Hum aapko dobara message nahi bhejenge.`,
    hi: `${awb} के लिए ऑटोमेटेड मैसेज बंद कर दिए गए हैं। हम आपको दोबारा मैसेज नहीं भेजेंगे।`,
    ta: `${awb} குறித்த தானியங்கி செய்திகள் நிறுத்தப்பட்டுள்ளன. இனி உங்களுக்கு செய்தி அனுப்ப மாட்டோம்.`,
  };
  return map[lang];
}

export function formatReminderMessage(
  lang: SupportedLanguage,
  shipment: SafeShipmentView
): string {
  const map: Record<SupportedLanguage, string> = {
    en: `Quick reminder for ${shipment.awb} (${shipment.brand}): please reply with your preferred delivery date/slot or updated address so we can help. Reply STOP to opt out.`,
    hinglish: `${shipment.awb} (${shipment.brand}) ke liye ek chhota reminder: kripya delivery date/slot ya updated address bata dijiye. STOP likhkar opt-out kar sakte hain.`,
    hi: `${shipment.awb} (${shipment.brand}) के लिए एक छोटा रिमाइंडर: कृपया अपनी पसंदीदा डिलीवरी तारीख/स्लॉट या नया पता साझा करें। बंद करने के लिए STOP लिखें।`,
    ta: `${shipment.awb} (${shipment.brand}) குறித்த நினைவூட்டல்: தயவுசெய்து விருப்பமான டெலிவரி தேதி/நேரம் அல்லது புதிய முகவரியைப் பகிரவும். நிறுத்த STOP என அனுப்பவும்.`,
  };
  return map[lang];
}

export function localizeReminderMessage(args: {
  shipment: { awb: string; brand: string };
  language: SupportedLanguage;
}): string {
  return formatReminderMessage(args.language, args.shipment as SafeShipmentView);
}

export function formatAbuseClose(
  lang: SupportedLanguage,
  awb: string
): string {
  const map: Record<SupportedLanguage, string> = {
    en: `I understand you may be frustrated, and I am closing this automated chat for ${awb} respectfully. No return (RTO) or change has been made to your shipment.`,
    hinglish: `Main aapki narazgi samajhta hoon aur ${awb} ki yeh automated chat aadar ke saath band kar raha hoon. Aapke shipment par koi RTO ya change nahi kiya gaya hai.`,
    hi: `मैं आपकी नाराज़गी समझता हूँ और ${awb} की यह ऑटोमेटेड चैट सम्मानपूर्वक बंद कर रहा हूँ। आपके शिपमेंट में कोई वापसी (RTO) या बदलाव नहीं किया गया है।`,
    ta: `உங்கள் சிரமத்தைப் புரிந்துகொண்டு, ${awb} குறித்த இந்த தானியங்கி உரையாடலை மரியாதையுடன் முடிக்கிறேன். உங்கள் ஆர்டரில் RTO அல்லது மாற்றம் எதுவும் செய்யப்படவில்லை.`,
  };
  return map[lang];
}

export function formatNoPromiseDeflection(
  lang: SupportedLanguage,
  awb: string
): string {
  const map: Record<SupportedLanguage, string> = {
    en: `I cannot promise or approve refunds, discounts, waivers, or free delivery for ${awb}. I can help you reschedule delivery, update your address, switch to prepaid, request a return, or connect you with our team.`,
    hinglish: `Main ${awb} ke liye refund, discount, waiver ya free delivery ka promise nahi kar sakta. Main delivery reschedule, address update, prepaid link, return request ya team handoff mein madad kar sakta hoon.`,
    hi: `मैं ${awb} के लिए रिफंड, छूट, शुल्क माफ़ी या मुफ्त डिलीवरी का वादा नहीं कर सकता। मैं डिलीवरी रीशेड्यूल, पता अपडेट, प्रीपेड भुगतान, वापसी या टीम सहायता में मदद कर सकता हूँ।`,
    ta: `${awb} ஆர்டருக்குத் திருப்பிச் செலுத்துதல் (refund), தள்ளுபடி அல்லது இலவச டெலிவரி குறித்து நான் உறுதி அளிக்க இயலாது. மறு டெலிவரி, முகவரி மாற்றம், ஆன்லைன் முன்பணம், திரும்ப அனுப்புதல் அல்லது உதவிக்குழு இணைப்பிற்கு உதவ முடியும்.`,
  };
  return map[lang];
}

export function formatOffTopicRedirect(
  lang: SupportedLanguage,
  awb: string
): string {
  const map: Record<SupportedLanguage, string> = {
    en: `I can only help with your delivery for ${awb}. Would you like to reschedule delivery, update your address, switch to prepaid, or request a return?`,
    hinglish: `Main sirf aapke ${awb} delivery ke baare mein madad kar sakta hoon. Kya aap reschedule, address update, prepaid payment ya return chahte hain?`,
    hi: `मैं केवल आपके ${awb} डिलीवरी में सहायता कर सकता हूँ। क्या आप डिलीवरी रीशेड्यूल, पता अपडेट, प्रीपेड भुगतान या वापसी चाहते हैं?`,
    ta: `${awb} டெலிவரி தொடர்பான உதவிகளை மட்டுமே என்னால் செய்ய முடியும். மறு டெலிவரி, முகவரி மாற்றம், ஆன்லைன் முன்பணம் அல்லது திரும்ப அனுப்ப உதவவா?`,
  };
  return map[lang];
}

export function formatHumanHandoff(
  lang: SupportedLanguage,
  awb: string
): string {
  const map: Record<SupportedLanguage, string> = {
    en: `I have paused the automated assistant and handed ${awb} over to our human delivery desk. An ops specialist will review and reply here shortly.`,
    hinglish: `Maine automated assistant pause karke ${awb} hamari human delivery team ko handoff kar diya hai. Jaldi hi team yahan reply karegi.`,
    hi: `मैंने ऑटोमेटेड असिस्टेंट रोककर ${awb} को हमारी सपोर्ट टीम को सौंप दिया है। हमारी टीम शीघ्र ही यहाँ उत्तर देगी।`,
    ta: `தானியங்கி உதவியாளரை நிறுத்தி, ${awb} வழக்கை எங்கள் மனித உதவிக்குழுவிற்கு மாற்றியுள்ளேன். விரைவில் குழுவினர் இங்கே பதிலளிப்பார்கள்.`,
  };
  return map[lang];
}

export function formatActionDisallowed(
  lang: SupportedLanguage,
  actionType: TmsActionType,
  awb: string
): string {
  const act = formatActionName(actionType, lang);
  const map: Record<SupportedLanguage, string> = {
    en: `${act} is currently disabled for ${awb} by brand policy. I can help with other options or connect you with our human team.`,
    hinglish: `Brand policy ke hisaab se ${awb} ke liye ${act} abhi allowed nahi hai. Aap dusra option chuniye ya main team ko handoff kar doon?`,
    hi: `ब्रांड नीति के अनुसार ${awb} के लिए ${act} अभी उपलब्ध नहीं है। आप कोई अन्य विकल्प चुनें या हमारी टीम से सहायता लें।`,
    ta: `பிராண்ட் கொள்கையின்படி ${awb} ஆர்டருக்கு ${act} தற்போது அனுமதிக்கப்படவில்லை. வேறு விருப்பத்தைத் தேர்ந்தெடுக்கவும் அல்லது உதவிக்குழுவுடன் இணைக்கவா?`,
  };
  return map[lang];
}

export function formatCancelledPending(
  lang: SupportedLanguage,
  awb: string
): string {
  const map: Record<SupportedLanguage, string> = {
    en: `No problem — I cancelled that pending request for ${awb}. Nothing was changed in the courier system. How else can I help?`,
    hinglish: `Koi baat nahi — ${awb} ki pending request cancel kar di hai. Courier system mein kuch bhi change nahi hua. Aur kaise madad karoon?`,
    hi: `कोई बात नहीं — ${awb} का लंबित अनुरोध रद्द कर दिया गया है। कूरियर सिस्टम में कोई बदलाव नहीं हुआ। मैं और कैसे मदद कर सकता हूँ?`,
    ta: `பரவாயில்லை — ${awb} நிலுவைக் கோரிக்கையை ரத்து செய்தேன். கூரியர் அமைப்பில் எந்த மாற்றமும் செய்யப்படவில்லை. வேறு எவ்வாறு உதவலாம்?`,
  };
  return map[lang];
}

export function formatEditPrompt(
  lang: SupportedLanguage,
  actionType: TmsActionType | null,
  shipment: SafeShipmentView,
  dates: AvailableDateOption[]
): string {
  if (actionType === "address") return formatAddressPrompt(lang, shipment);
  if (actionType === "reattempt") return formatSlotPrompt(lang, dates);
  const map: Record<SupportedLanguage, string> = {
    en: `Sure, what would you like to change for ${shipment.awb}? You can choose a delivery date/slot, update your address, switch to prepaid, or request a return.`,
    hinglish: `Bilkul, ${shipment.awb} ke liye kya badalna chahte hain? Delivery date/slot, address update, prepaid payment ya return bataiye.`,
    hi: `बिल्कुल, ${shipment.awb} के लिए क्या बदलना चाहते हैं? डिलीवरी तारीख/स्लॉट, पता अपडेट, प्रीपेड या वापसी बताएं।`,
    ta: `நிச்சயமாக, ${shipment.awb} ஆர்டரில் என்ன மாற்ற வேண்டும்? டெலிவரி தேதி/நேரம், முகவரி, ஆன்லைன் முன்பணம் அல்லது திரும்ப அனுப்புதல் குறித்துப் பகிரவும்.`,
  };
  return map[lang];
}

export function formatClarifyMessage(
  lang: SupportedLanguage,
  shipment: SafeShipmentView,
  dates: AvailableDateOption[]
): string {
  const dateList = dates.map((d) => d.label).join(" / ");
  const map: Record<SupportedLanguage, string> = {
    en: `I want to help with ${shipment.awb}. Please choose: reschedule (${dateList} + Morning/Afternoon/Evening), update address, pay online (prepaid), or cancel/return (RTO).`,
    hinglish: `Main ${shipment.awb} mein madad karna chahta hoon. Kripya batayein: reschedule (${dateList} + Subah/Dopahar/Shaam), address update, online prepaid, ya cancel/return (RTO).`,
    hi: `मैं ${shipment.awb} में मदद करना चाहता हूँ। कृपया चुनें: रीशेड्यूल (${dateList} + सुबह/दोपहर/शाम), पता अपडेट, ऑनलाइन प्रीपेड, या रद्द/वापसी (RTO)।`,
    ta: `${shipment.awb} ஆர்டருக்கு உதவ விரும்புகிறேன். தயவுசெய்து தேர்வு செய்யவும்: மறு டெலிவரி (${dateList} + காலை/மதியம்/மாலை), முகவரி மாற்றம், ஆன்லைன் முன்பணம், அல்லது ரத்து/திரும்ப அனுப்புதல் (RTO).`,
  };
  return map[lang];
}

/**
 * Generates a concise recap when the user manually switches language,
 * preserving tracking IDs, PINs, addresses, amounts, and confirmed outcome intact.
 */
export function formatLanguageSwitchedMessage(
  lang: SupportedLanguage,
  shipment: SafeShipmentView,
  state: ConversationState,
  pendingAction: PendingAction | null,
  dates: AvailableDateOption[],
  now?: Date | number | string
): string {
  const awb = shipment.awb;
  const cod = codClause(shipment, lang);

  if (state === "resolved") {
    if (shipment.status === "resolved_reattempt" && shipment.scheduled_date && shipment.scheduled_slot) {
      return formatConfirmedSuccess(
        lang,
        "reattempt",
        { date: shipment.scheduled_date, slot: shipment.scheduled_slot },
        shipment,
        now
      );
    }
    if (shipment.status === "resolved_address") {
      return formatConfirmedSuccess(
        lang,
        "address",
        {
          line1: shipment.address_line1,
          landmark: shipment.address_landmark,
          city: shipment.address_city,
          pincode: shipment.address_pincode,
        },
        shipment,
        now
      );
    }
    if (shipment.status === "resolved_prepaid") {
      return formatConfirmedSuccess(lang, "payment_mode", { mode: "prepaid" }, shipment, now);
    }
    if (shipment.status === "resolved_rto") {
      return formatConfirmedSuccess(lang, "rto", {}, shipment, now);
    }
  }

  if (pendingAction) {
    return formatConfirmationSummary(
      lang,
      pendingAction.action_type,
      pendingAction.payload as Record<string, unknown>,
      shipment,
      now
    );
  }

  const label: Record<SupportedLanguage, string> = {
    en: `Language set to English for ${awb}${cod} (PIN ${shipment.address_pincode}).`,
    hinglish: `Bhasha Hinglish set ho gayi hai ${awb}${cod} ke liye (PIN ${shipment.address_pincode}).`,
    hi: `${awb}${cod} के लिए भाषा हिंदी सेट कर दी गई है (PIN ${shipment.address_pincode})।`,
    ta: `${awb}${cod} க்கான மொழி தமிழ் என மாற்றப்பட்டுள்ளது (PIN ${shipment.address_pincode}).`,
  };

  if (state === "awaiting_address") {
    return `${label[lang]} ${formatAddressPrompt(lang, shipment)}`;
  }
  if (state === "awaiting_slot") {
    return `${label[lang]} ${formatSlotPrompt(lang, dates)}`;
  }
  const dateList = dates.map((d) => d.label).join(" / ");
  const next: Record<SupportedLanguage, string> = {
    en: `Available dates: ${dateList}. How would you like to proceed?`,
    hinglish: `Available dates: ${dateList}. Aap kaise proceed karna chahte hain?`,
    hi: `उपलब्ध तारीखें: ${dateList}। आप कैसे आगे बढ़ना चाहेंगे?`,
    ta: `கிடைக்கும் தேதிகள்: ${dateList}. எவ்வாறு தொடர விரும்புகிறீர்கள்?`,
  };
  return `${label[lang]} ${next[lang]}`;
}

export function buildQuickReplies(
  lang: SupportedLanguage,
  state: ConversationState,
  _shipment: SafeShipmentView,
  allowedActions: BrandSettings["allowed_actions"],
  dates: AvailableDateOption[]
): QuickReplyOption[] {
  if (
    state === "opted_out" ||
    state === "escalated" ||
    state === "closed_polite" ||
    state === "resolved"
  ) {
    return [];
  }

  if (
    state === "awaiting_confirmation" ||
    state === "awaiting_prepaid_confirm" ||
    state === "awaiting_rto_confirm" ||
    state === "awaiting_no_order_confirm"
  ) {
    const labels: Record<SupportedLanguage, [string, string, string]> = {
      en: ["Confirm", "Edit", "Cancel"],
      hinglish: ["Confirm / Haan", "Badlo", "Cancel"],
      hi: ["पुष्टि करें", "बदलें", "रद्द करें"],
      ta: ["உறுதி செய்", "மாற்று", "ரத்து செய்"],
    };
    const [c, e, x] = labels[lang];
    return [
      { id: "confirm", label: c, value: "confirm" },
      { id: "edit", label: e, value: "edit" },
      { id: "cancel", label: x, value: "cancel" },
    ];
  }

  const out: QuickReplyOption[] = [];
  const firstDate = dates[0];
  const labels: Record<
    SupportedLanguage,
    { reschedule: string; address: string; prepaid: string; rto: string; human: string }
  > = {
    en: {
      reschedule: firstDate ? `Re-attempt ${firstDate.label}` : "Re-attempt",
      address: "Update address",
      prepaid: "Pay online (Prepaid)",
      rto: "Cancel / Return",
      human: "Talk to agent",
    },
    hinglish: {
      reschedule: firstDate ? `${firstDate.label} bhejo` : "Dobara delivery",
      address: "Address update",
      prepaid: "Online pay (Prepaid)",
      rto: "Cancel / Return",
      human: "Agent se baat",
    },
    hi: {
      reschedule: firstDate ? `${firstDate.label} भेजें` : "दोबारा डिलीवरी",
      address: "पता अपडेट",
      prepaid: "ऑनलाइन भुगतान",
      rto: "रद्द / वापसी",
      human: "टीम से बात",
    },
    ta: {
      reschedule: firstDate ? `${firstDate.label} அனுப்பு` : "மறு டெலிவரி",
      address: "முகவரி மாற்றம்",
      prepaid: "ஆன்லைன் முன்பணம்",
      rto: "ரத்து / திரும்ப",
      human: "உதவிக்குழு",
    },
  };
  const l = labels[lang];

  if (allowedActions.includes("reattempt") && firstDate) {
    out.push({
      id: "reschedule",
      label: l.reschedule,
      value: `${firstDate.date} morning`,
    });
  }
  if (allowedActions.includes("address")) {
    out.push({ id: "address", label: l.address, value: l.address });
  }
  if (allowedActions.includes("payment_mode")) {
    out.push({ id: "prepaid", label: l.prepaid, value: l.prepaid });
  }
  if (allowedActions.includes("rto")) {
    out.push({ id: "rto", label: l.rto, value: l.rto });
  }
  out.push({ id: "human", label: l.human, value: l.human });

  return out;
}

export function formatActionSummaryText(
  actionType: TmsActionType,
  payload: Record<string, unknown>
): string {
  if (actionType === "reattempt") {
    return `Re-attempt on ${String(payload.date ?? "")} (${String(payload.slot ?? "")})`;
  }
  if (actionType === "address") {
    return `Update address to ${formatAddressCompact({
      line1: String(payload.line1 ?? ""),
      landmark: String(payload.landmark ?? ""),
      city: String(payload.city ?? ""),
      pincode: String(payload.pincode ?? ""),
    })}`;
  }
  if (actionType === "payment_mode") {
    return "Switch COD to prepaid online payment";
  }
  if (actionType === "rto") {
    return `Return to origin (RTO): ${String(payload.reason ?? "customer_requested")}`;
  }
  return "Opt out of further messages";
}

export type { ReattemptPayload, AddressPayload };

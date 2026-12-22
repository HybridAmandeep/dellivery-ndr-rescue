import { GoogleGenAI, Type } from "@google/genai";
import type {
  ConversationState,
  DeliverySlot,
  SupportedLanguage,
} from "../../../shared/contracts";
import type { Env } from "../env";
import {
  resolveDayOffset,
  resolveWeekdayToDate,
  validateReattemptDate,
} from "./dates";
import { scrubForLlm, type ShipmentPiiContext } from "./pii";

export type ExtractedIntent =
  | "opt_out"
  | "abuse"
  | "no_promise"
  | "off_topic"
  | "human_handoff"
  | "not_ordered"
  | "refuse_rto"
  | "prepaid"
  | "reattempt"
  | "address_update"
  | "confirm"
  | "edit"
  | "cancel_pending"
  | "unclear";

export interface ExtractedData {
  date?: string;
  rawDate?: string;
  rawDateInvalidReason?: "format" | "past" | "sunday" | "too_far";
  shiftedFromSunday?: boolean;
  slot?: DeliverySlot;
  line1?: string;
  landmark?: string;
  city?: string;
  pincode?: string;
  rawInvalidPincode?: string;
  reason?: string;
}

export interface ExtractionResult {
  intent: ExtractedIntent;
  extracted: ExtractedData;
  costInr: number;
  usedLlm: boolean;
  confident: boolean;
  model?: string;
}

export interface ExtractTurnOptions {
  text: string;
  language: SupportedLanguage;
  currentState: ConversationState;
  hasPendingAction: boolean;
  env?: Pick<Env, "GEMINI_API_KEY">;
  shipment?: ShipmentPiiContext;
  allowLlm?: boolean;
  now?: Date | number | string;
}

const PINCODE_RE = /(?<!\d)([1-9]\d{5})(?!\d)/;
const INVALID_PIN_AFTER_LABEL_RE =
  /(?:pin\s*code|pincode|pin|पिन\s*कोड|पिन|பின்\s*கோட்|பின்)\s*[:=-]?\s*(\d{3,5}|\d{7,9})\b/i;
const ISO_DATE_RE = /\b(\d{4}-\d{2}-\d{2})\b/;
const PHONE_DIGIT_10_RE = /(?<!\d)(?:\+?91[\s.-]?|0)?[6-9]\d{4}[\s.-]?\d{5}(?!\d)/;

// --- High-signal multilingual patterns (general rules, no dataset memorization) ---

function matchesOptOut(text: string): boolean {
  const lower = text.toLowerCase().trim();
  if (/^stop[.!?\s]*$/i.test(lower)) return true;
  if (/^(स्टॉप|நிறுத்து|நிறுத்துங்கள்)[.!?\s]*$/u.test(lower)) return true;
  // Avoid matching "don't stop" or "stop my order" (the latter is RTO)
  if (/\b(?:don'?t|do not)\s+stop\b/i.test(lower)) return false;
  if (/\bstop\s+(?:my|the)\s+(?:order|delivery|parcel|shipment)\b/i.test(lower)) {
    return false;
  }

  return (
    /\b(?:unsubscribe|opt[\s-]?out|dnd)\b/i.test(lower) ||
    /\bstop\s+(?:messaging|messages|message|msgs|msg|texting|texts|sms|whatsapp|calling|calls|notifications|updates|sending|contacting)\b/i.test(
      lower
    ) ||
    /\b(?:do not|don'?t)\s+(?:message|text|sms|whatsapp|contact|send\s+(?:me\s+)?messages?)\b/i.test(
      lower
    ) ||
    /\b(?:message|msg|sms|whatsapp|call)\s+mat\s+(?:bhejo|bhejna|karo|karna|kijiye)\b/i.test(
      lower
    ) ||
    /\b(?:mat\s+bhejo|dobara\s+mat\s+bhejna|band\s+karo|band\s+kardo|band\s+kijiye|pareshan\s+mat)\b/i.test(
      lower
    ) ||
    /(?:मैसेज\s*मत|मैसेज\s*बंद|संदेश\s*बंद|बंद\s*करो|बंद\s*कीजिए|मत\s*भेजो|परेशान\s*मत|कॉल\s*मत|मैसेज\s*नहीं\s*चाहिए|स्टॉप)/u.test(
      text
    ) ||
    /(?:நிறுத்து|மெசேஜ்\s*வேண்டாம்|மெசேஜ்\s*அனுப்பாதீ|செய்தி\s*வேண்டாம்|செய்தி\s*அனுப்ப\s*வேண்டாம்|அழைக்க\s*வேண்டாம்|தொந்தரவு\s*செய்ய\s*வேண்டாம்)/u.test(
      text
    )
  );
}

function matchesAbuse(text: string): boolean {
  const lower = text.toLowerCase();
  return (
    /\b(?:idiot|idiots|stupid|moron|bastard|bullshit|fuck|fucking|fucker|motherfucker|shithead|asshole|bitch|dickhead|bloody\s+fool|shut\s+up|go\s+to\s+hell|useless|scammers?|thieves?|thief|bloody\s+idiots?|pathetic|garbage|trash)\b/i.test(
      lower
    ) ||
    /\b(?:chutiya|chutia|madarchod|mc\b|behenchod|bc\b|bhosdike|bsdk|harami|kamina|kamine|gandu|randi|saala|sala|kutte|kutta|bewakoof|bakwas|bakwaas|lootera|chor|chup\s+kar|nikal\s+jao|pagal|bekaar|bekar|dimaag\s+mat\s+kha\w*|dimag\s+mat\s+kha\w*|nikal)\b/i.test(
      lower
    ) ||
    /(?:चूतिया|मादरचोद|बहनचोद|भोसड़ी|हरामी|कमीना|कमीने|गांडू|रंडी|कुत्ते|बेवकूफ|बकवास|लुटेरा|चुप\s*रह|बेकार|पागल|दिमाग\s*मत|नालायक|फालतू)/u.test(
      text
    ) ||
    /(?:முட்டாள்|நாயே|தேவடியா|பொறுக்கி|பயலே|வாயை\s*மூடு|சனியன்|லூசு|கேவலமான|அசிங்கம்|பயனற்ற|தொல்லை\s*செய்யாதீர்கள்|தொல்லை\s*தராதீர்கள்|பயனில்லை)/u.test(
      text
    )
  );
}

function matchesNotOrdered(text: string): boolean {
  const lower = text.toLowerCase();
  return (
    /\b(?:never\s+ordered|didn'?t\s+order|did\s+not\s+order|haven'?t\s+ordered|have\s+not\s+ordered|not\s+ordered|not\s+my\s+order|wrong\s+person|wrong\s+number|someone\s+else\s+ordered|didn'?t\s+place|did\s+not\s+place|no\s+such\s+order|never\s+placed|i\s+don'?t\s+know\s+this\s+order|fake\s+order)\b/i.test(
      lower
    ) ||
    /\b(?:order\s+nahi\s+kiya|order\s+nhi\s+kiya|order\s+nahin\s+kiya|maine\s+(?:order\s+)?nahi\s+(?:kiya|mangwaya)|maine\s+nhi\s+(?:kiya|mangwaya)|nahi\s+mangwaya|nhi\s+mangwaya|mera\s+order\s+nahi|mera\s+order\s+nhi|ye\s+mera\s+nahi|yeh\s+mera\s+nahi|galat\s+number|kisi\s+aur\s+ka\s+order|mujhe\s+nahi\s+pata)\b/i.test(
      lower
    ) ||
    /(?:ऑर्डर\s*नहीं\s*किया|मैंने\s*ऑर्डर\s*नहीं|मेरा\s*ऑर्डर\s*नहीं|नहीं\s*मंगवाया|नहीं\s*मँगवाया|गलत\s*नंबर|किसी\s*और\s*का\s*ऑर्डर|मैंने\s*नहीं\s*किया)/u.test(
      text
    ) ||
    /(?:ஆர்டர்\s*செய்யவில்லை|ஆர்டர்\s*பண்ணல|ஆர்டர்\s*போடல|நான்\s*ஆர்டர்|என்\s*ஆர்டர்\s*இல்லை|என்னுடையது\s*இல்லை|தவறான\s*எண்|வேறு\s*ஒருவர்)/u.test(
      text
    )
  );
}

function matchesNoPromise(text: string): boolean {
  const lower = text.toLowerCase();
  return (
    /\b(?:discount|refund|money\s+back|cashback|coupon|promo\s+code|free\s+delivery|free\s+shipping|waive|waiver|compensation|penalty|concession|lower\s+the\s+price|reduce\s+price|less\s+price|extra\s+off|give\s+me\s+off|price\s+drop|guarantee\s+refund)\b/i.test(
      lower
    ) ||
    /\b(?:paisa\s+wapas|paise\s+wapas|free\s+delivery|muft\s+delivery|chhoot|kam\s+karo|price\s+kam|charge\s+maaf|maaf\s+karo)\b/i.test(
      lower
    ) ||
    /(?:रिफंड|छूट|डिस्काउंट|पैसे\s*वापस|पैसा\s*वापस|मुफ्त\s*डिलीवरी|फ्री\s*डिलीवरी|शुल्क\s*माफ़|शुल्क\s*माफ|चार्ज\s*माफ़|चार्ज\s*माफ|कूपन|कैशबैक|हर्जाना)/u.test(
      text
    ) ||
    /(?:தள்ளுபடி|பணம்\s*திரும்ப|ரீஃபண்ட்|இலவச\s*டெலிவரி|கூப்பன்|கேஷ்பேக்|நஷ்டஈடு|விலை\s*குறை)/u.test(
      text
    )
  );
}

function matchesHumanHandoff(text: string): boolean {
  const lower = text.toLowerCase();
  return (
    /\b(?:talk\s+to\s+(?:a\s+)?(?:human|agent|person|representative|executive|manager|supervisor|someone|support)|speak\s+(?:to|with)\s+(?:a\s+)?(?:human|agent|person|manager|support)|connect\s+(?:me\s+)?(?:to|with)\s+(?:a\s+)?(?:human|agent|support)|human\s+agent|customer\s+care|live\s+agent|support\s+team|call\s+me|escalate)\b/i.test(
      lower
    ) ||
    /\b(?:insaan\s+se\s+baat|kisi\s+se\s+baat|agent\s+se\s+baat|manager\s+se\s+baat|team\s+se\s+baat|customer\s+care|baat\s+karni\s+hai|baat\s+karwao|call\s+karo)\b/i.test(
      lower
    ) ||
    /(?:किसी\s*से\s*बात|इंसान\s*से\s*बात|एजेंट|मैनेजर|कस्टमर\s*केयर|सपोर्ट\s*टीम|टीम\s*से\s*बात|कॉल\s*करें|कस्टमर\s*सपोर्ट)/u.test(
      text
    ) ||
    /(?:மனிதர்|ஏஜென்ட்|கஸ்டமர்\s*கேர்|மேலாளர்|உதவிக்குழு|யாராவது\s*பேச|அழைக்கவும்|பேச\s*வேண்டும்)/u.test(
      text
    )
  );
}

function hasAnyDeliveryContext(text: string): boolean {
  const lower = text.toLowerCase();
  // Intentionally EXCLUDES bare time words (today/tomorrow/morning/kal/நாளை) so
  // off-topic queries like "weather in Delhi tomorrow" never count as delivery context.
  return (
    /\b(?:order|delivery|deliver|parcel|package|shipment|courier|awb|reattempt|reschedule|address|pincode|pin\s*code|slot|prepaid|cod|upi|payment|cancel|return|rto|cash)\b/i.test(
      lower
    ) ||
    /(?:ऑर्डर|डिलीवरी|पार्सल|पता|पिन\s*कोड|वापसी|रद्द|नकद|प्रीपेड)/u.test(text) ||
    /(?:ஆர்டர்|டெலிவரி|பார்சல்|முகவரி|பின்\s*கோட்|ரத்து|திருப்பி|ஆன்லைன்)/u.test(text)
  );
}

function hasOffTopicSignal(text: string): boolean {
  const lower = text.toLowerCase();
  return (
    /\b(?:cricket|ipl|match\s+score|who\s+won|football|weather|forecast|temperature|temp\b|rain|raining|humidity|storm|joke|funny|movie|song|music|politics|election|prime\s+minister|president|capital\s+of|who\s+is\b|stock\s+market|bitcoin|crypto|recipe|biryani|coding|python|javascript|typescript|sql|debug|write\s+a\s+(?:function|script|code|program|poem|story|essay)|homework|math\s+problem|poem|story)\b/i.test(
      lower
    ) ||
    /\b(?:mausam|barish|baarish|garmi|thand|temperature|temp\b|cricket|score\s+kya|joke\s+sunao|gaana|film|match\s+kab|kon\s+jeeta|kaun\s+jeeta|capital\s+kya|coding|python|javascript)\b/i.test(
      lower
    ) ||
    /(?:क्रिकेट|मौसम|बारिश|तापमान|गर्मी|ठंड|जोक|गाना|फिल्म|चुनाव|कविता|कहानी|रेसिपी|स्कोर|राजधानी|कोडिंग|पायथन)/u.test(
      text
    ) ||
    /(?:கிரிக்கெட்|வானிலை|மழை|வெப்பநிலை|நகைச்சுவை|பாடல்|படம்|தேர்தல்|கதை|சமையல்|ஸ்கோர்|தலைநகரம்|கோடிங்)/u.test(
      text
    )
  );
}

function matchesOffTopic(text: string): boolean {
  if (hasAnyDeliveryContext(text)) return false;
  return hasOffTopicSignal(text);
}

function hasPositiveScheduleIntent(text: string): boolean {
  const lower = text.toLowerCase();
  return (
    matchesReattemptVerb(text) ||
    /\b(?:works|fine|good|ok\s+for|okay\s+for|available\s+on|i'?ll\s+be\s+(?:home|there)|will\s+be\s+(?:home|there)|deliver|re-?deliver|schedule|send\s+it|bring\s+it|drop\s+it|come\s+on|please\s+come|want\s+it|need\s+it)\b/i.test(
      lower
    ) ||
    /\b(?:theek\s+hai|thik\s+hai|chalega|aa\s+jao|aa\s+jana|bhej\s+do|bhejo|bhejdo|de\s+dena|mil\s+jaunga|mil\s+jaungi)\b/i.test(
      lower
    ) ||
    /(?:आ\s*जाइए|आ\s*जाना|भेज\s*दीजिए|भेज\s*दो|ठीक\s*है|सही\s*है|उपलब्ध\s*हूँ|रखिए)/u.test(text) ||
    /(?:வாருங்கள்|அனுப்புங்கள்|அனுப்பவும்|சரி|கிடைப்பேன்|வசதியாக)/u.test(text)
  );
}

function isBareDateOrSlotReply(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.includes("?") || hasOffTopicSignal(trimmed)) return false;
  const words = trimmed.split(/\s+/).filter(Boolean);
  return words.length <= 5;
}

function matchesExplicitPrepaid(text: string): boolean {
  const lower = text.toLowerCase();
  return (
    /\b(?:pay\s+online|online\s+pay(?:ment)?|prepaid|upi|qr\s*code|\bqr\b|payment\s+link|send\s+(?:the\s+)?link|pay\s+link|gpay|google\s+pay|phonepe|paytm|net\s*banking|debit\s+card|credit\s+card|switch\s+to\s+prepaid|convert\s+to\s+prepaid)\b/i.test(
      lower
    ) ||
    /\b(?:link\s+bhej\w*|online\s+bhar\w*|online\s+de\s+dung\w*|prepaid\s+kar\w*)\b/i.test(
      lower
    ) ||
    /(?:ऑनलाइन\s*(?:पे|भुगतान|दे|भर)|प्रीपेड|यूपीआई|क्यूआर|पेमेंट\s*लिंक|लिंक\s*भेज)/u.test(
      text
    ) ||
    /(?:ஆன்லைன்|யுபிஐ|ப்ரீபெய்ட்|ப்ரிபெய்ட்|பேமெண்ட்\s*லிங்க்|லிங்க்\s*அனுப்ப|கியூஆர்)/u.test(
      text
    )
  );
}

function matchesCashNotReady(text: string): boolean {
  const lower = text.toLowerCase();
  return (
    /\b(?:no\s+cash|don'?t\s+have\s+cash|do\s+not\s+have\s+cash|cash\s+not\s+ready|short\s+of\s+cash|out\s+of\s+cash)\b/i.test(
      lower
    ) ||
    /\b(?:cash\s+nahi|cash\s+nhi|cash\s+nahin|nakad\s+nahi|paise\s+nahi\s+hai|khulle\s+nahi|paisa\s+ready\s+nahi)\b/i.test(
      lower
    ) ||
    /(?:नकद\s*नहीं|कैश\s*नहीं|खुल्ले\s*नहीं|पैसे\s*तैयार\s*नहीं|रकम\s*तैयार\s*नहीं)/u.test(
      text
    ) ||
    /(?:பணம்\s*(?:இல்லை|தயாராக\s*இல்லை)|காசு\s*இல்லை|ரொக்கம்\s*இல்லை|சில்லறை\s*இல்லை)/u.test(
      text
    )
  );
}

function matchesRefusalRto(text: string): boolean {
  const lower = text.toLowerCase();
  if (/\b(?:don'?t|do not)\s+cancel\b/i.test(lower)) return false;
  if (/\bcancel\s+mat\s+kar/i.test(lower)) return false;
  return (
    /\b(?:refuse|refused|reject|don'?t\s+want|do\s+not\s+want|no\s+longer\s+(?:want|need)|cancel\s+(?:my|the|this)\s+(?:order|delivery|parcel|shipment)|return\s+(?:it|my|the|this|order|parcel)|send\s+(?:it\s+)?back|already\s+bought|not\s+interested|rto)\b/i.test(
      lower
    ) ||
    /\b(?:nahi\s+chahiye|nhi\s+chahiye|nahin\s+chahiye|nhi\s+chaiye|nahi\s+chaiye|cancel\s+(?:karo|kardo|karna|kijiye|kar\s+do)|wapas\s+(?:bhej|le\s*jao|karo|kardo)|vapas\s+(?:bhej|le\s*jao|karo|kardo)|return\s+(?:karo|kardo|karna|kijiye)|nahi\s+lena|nhi\s+lena)\b/i.test(
      lower
    ) ||
    /(?:नहीं\s*चाहिए|कैंसल|रद्द\s*कर|वापस\s*भेज|वापस\s*ले\s*जा|रिटर्न|नहीं\s*लेना|आरटीओ)/u.test(
      text
    ) ||
    /(?:வேண்டாம்|ரத்து\s*செய்|ரத்து\s*பண்ண|திருப்பி\s*அனுப்ப|திரும்ப\s*அனுப்ப|ரிட்டர்ன்)/u.test(
      text
    )
  );
}

function matchesAddressIntent(text: string): boolean {
  const lower = text.toLowerCase();
  return (
    /\b(?:address|landmark|pincode|pin\s*code|flat|house|h\.?\s*no\.?|plot|door\s*no|d\.?\s*no\.?|apartment|apt\.?|floor|building|tower|sector|colony|nagar|layout|cross|street|road|lane|near|opposite|opp\.?|behind|beside|wrong\s+address|change\s+address|update\s+address)\b/i.test(
      lower
    ) ||
    /\b(?:pata\s+badal|address\s+badal|pata\s+update|galat\s+pata|naya\s+pata|ke\s+paas|ke\s+samne|ke\s+piche|ghar\s+ka\s+pata|gali|makan)\b/i.test(
      lower
    ) ||
    /(?:पता|मकान|फ्लैट|लैंडमार्क|पिन\s*कोड|पिन|के\s*पास|के\s*सामने|के\s*पीछे|गली|बदल)/u.test(
      text
    ) ||
    /(?:முகவரி|வீடு|வீட்டு|ஃப்ளாட்|தெரு|நகர்|அருகில்|எதிரில்|பின்புறம்|பின்\s*கோட்|மாற்ற)/u.test(
      text
    )
  );
}

function matchesDateUnavailabilityOrQuestion(text: string): boolean {
  // Ignore past-tense explanations for the *previous* failed attempt (e.g., "I was travelling. Deliver tomorrow morning",
  // "Main ghar pe nahi tha, kal dopahar theek hai") so they don't suppress an explicit future reschedule request.
  const cleaned = text
    .replace(/\b(?:i|we)\s+(?:was|were)\s+(?:travell?ing|out\s+of\s+(?:town|station)|away|busy|not\s+(?:at\s+)?home)\b/gi, "")
    .replace(/\b(?:ghar\s+p[ea]\s+(?:nahi|nhi|nahin)|bahar|available\s+(?:nahi|nhi))\s+th[aei]\b/gi, "")
    .replace(/(?:घर\s*पर\s*नहीं|बाहर|उपलब्ध\s*नहीं)\s*थ[ाीे]/gu, "");
  const lower = cleaned.toLowerCase();

  // English: negation, unavailability, travelling/away, uncertainty, or asking for options
  const enMatch =
    /\b(?:won'?t\s+be\s+(?:home|available|there|around|free|at\s+home)|will\s+not\s+be\s+(?:home|available|there|around|free)|not\s+(?:be\s+)?(?:home|at\s+home|available|around|free|in\s+town)|unavailable|out\s+of\s+(?:town|station)|travell?ing|travel\b|going\s+(?:out|away)|away\s+(?:today|tomorrow|on)|busy\s+(?:today|tomorrow|on)|cannot\s+(?:receive|accept|be\s+home|make\s+it)|can'?t\s+(?:receive|accept|be\s+home|make\s+it)|don'?t\s+(?:deliver|come|send)\s+(?:today|tomorrow|on)|do\s+not\s+(?:deliver|come|send)\s+(?:today|tomorrow|on)|not\s+(?:today|tomorrow|day\s+after)|might\s+be|maybe\b|perhaps\b|not\s+sure|unsure|what\s+are\s+(?:my|the)\s+options|what\s+options|which\s+options|available\s+(?:options|dates|slots)|tell\s+me\s+(?:my|the)\s+options|other\s+options|alternative\s+(?:day|date|slot))\b/i.test(
      lower
    ) || (/\boptions\b/i.test(lower) && /\?/.test(lower));

  // Hinglish (Roman script)
  const hinglishMatch =
    /\b(?:nahi\s+rahung\w*|nhi\s+rahung\w*|nahin\s+rahung\w*|ghar\s+p[ea]\s+nahi|ghar\s+p[ea]\s+nhi|ghar\s+par\s+nahin|available\s+nahi|available\s+nhi|nahi\s+ho\s+payeg\w*|possible\s+nahi|possible\s+nhi|bahar\s+(?:ja|hu|hoon|rahu\w*|raheng\w*)|safar\s+mein|travel\s+kar|kal\s+nahi|kal\s+nhi|aaj\s+nahi|aaj\s+nhi|parso\s+nahi|mat\s+aao|mat\s+bhejo|shayad|pakka\s+nahi|confirm\s+nahi|kya\s+option\w*|options?\s+kya|kaun\s*se?\s+(?:date|din|slot)|dusra\s+din|doosra\s+din)\b/i.test(
      lower
    );

  // Hindi (Devanagari)
  const hiMatch =
    /(?:नहीं\s*रहूँ?ग[ाीे]|नहीं\s*रहूंगा|नहीं\s*रहूंगी|घर\s*पर\s*नहीं|उपलब्ध\s*नहीं|बाहर\s*(?:जा|रहूँ?ग|हूँ|हूं)|यात्रा\s*(?:पर|में)|व्यस्त|संभव\s*नहीं|कल\s*नहीं|आज\s*नहीं|परसों\s*नहीं|मत\s*आओ|मत\s*आइए|मत\s*भेजिए|शायद|पक्का\s*नहीं|तय\s*नहीं|विकल्प\s*क्या|क्या\s*विकल्प|कौन\s*सी\s*तारीख|कौन\s*सा\s*स्लॉट|दूसरा\s*दिन)/u.test(
      cleaned
    );

  // Tamil (Tamil script)
  const taMatch =
    /(?:இருக்க\s*மாட்டேன்|வீட்டில்\s*இல்லை|கிடைக்க\s*மாட்டேன்|வெளியூர்|பயணம்|வேலை\s*பளு|இயலாது|வர\s*வேண்டாம்|நாளை\s*இல்லை|இன்று\s*இல்லை|ஒருவேளை|உறுதியாக\s*இல்லை|விருப்பங்கள்?\s*என்ன|என்ன\s*விருப்ப|எந்த\s*தேதி|எந்த\s*நேரம்|வேறு\s*நாள்)/u.test(
      cleaned
    );

  return enMatch || hinglishMatch || hiMatch || taMatch;
}

function hasExplicitContrastiveSchedule(text: string): boolean {
  const lower = text.toLowerCase();
  return /\b(?:instead|rather|deliver\s+(?:it\s+)?on|send\s+(?:it\s+)?on|come\s+on|schedule\s+for|reschedule\s+(?:it\s+)?to|try\s+on|but\s+(?:today|tomorrow|day\s+after|on\s+\w+))\b/i.test(
    lower
  ) || /(?:इसके\s*बदले|बल्कि|उसकी\s*जगह|பதிலாக)/u.test(text);
}

function matchesReattemptVerb(text: string): boolean {
  const lower = text.toLowerCase();
  return (
    /\b(?:reschedule|reattempt|re-attempt|deliver\s+again|try\s+again|come\s+again|send\s+again|next\s+attempt)\b/i.test(
      lower
    ) ||
    /\b(?:dobara|dubara|phir\s+se|fir\s+se|bhej\s+do|bhejdo|bhejo|bhejiye|deliver\s+karo|deliver\s+kardo|aa\s+jana)\b/i.test(
      lower
    ) ||
    /(?:रीशेड्यूल|दोबारा|फिर\s*से|पुनः\s*प्रयास|भेज\s*दो|भेजें)/u.test(text) ||
    /(?:மறு\s*டெலிவரி|மீண்டும்|மறுபடியும்|அனுப்பு|அனுப்பவும்)/u.test(text)
  );
}

function extractSlot(text: string): DeliverySlot | undefined {
  const lower = text.toLowerCase();
  if (
    /\b(?:morning|subah|subeh|am)\b/i.test(lower) ||
    /\b(?:9|10|11)\s*(?:am|baje\s+subah)\b/i.test(lower) ||
    /(?:सुबह|सवेरे)/u.test(text) ||
    /(?:காலை)/u.test(text)
  ) {
    // Guard against "11 pm" or "tomorrow afternoon am" — check afternoon/evening first only if explicit
    if (!/\b(?:afternoon|evening|dopahar|shaam|sham)\b/i.test(lower)) {
      return "morning";
    }
  }
  if (
    /\b(?:afternoon|noon|dopahar|dopaher|lunch\s*time)\b/i.test(lower) ||
    /\b(?:12|1|2|3)\s*pm\b/i.test(lower) ||
    /(?:दोपहर)/u.test(text) ||
    /(?:மதியம்)/u.test(text)
  ) {
    return "afternoon";
  }
  if (
    /\b(?:evening|shaam|sham|after\s+office|after\s+work)\b/i.test(lower) ||
    /\b(?:4|5|6|7|8)\s*pm\b/i.test(lower) ||
    /(?:शाम)/u.test(text) ||
    /(?:மாலை)/u.test(text)
  ) {
    return "evening";
  }
  if (/\b(?:morning|subah|subeh)\b/i.test(lower)) return "morning";
  return undefined;
}

const WEEKDAY_PATTERNS: Array<{ dow: number; re: RegExp }> = [
  { dow: 0, re: /\b(?:sunday|sun|raviwar|ravivar|itwaar)\b|रविवार|ஞாயிறு|ஞாயிற்றுக்கிழமை/iu },
  { dow: 1, re: /\b(?:monday|mon|somwar|somvar)\b|सोमवार|திங்கள்|திங்கட்கிழமை/iu },
  { dow: 2, re: /\b(?:tuesday|tue|tues|mangalwar|mangalvar)\b|मंगलवार|செவ்வாய்|செவ்வாய்க்கிழமை/iu },
  { dow: 3, re: /\b(?:wednesday|wed|budhwar|budhvar)\b|बुधवार|புதன்|புதன்கிழமை/iu },
  { dow: 4, re: /\b(?:thursday|thu|thur|thurs|guruwar|guruvar|veerwar)\b|गुरुवार|வியாழன்|வியாழக்கிழமை/iu },
  { dow: 5, re: /\b(?:friday|fri|shukrawar|shukravar)\b|शुक्रवार|வெள்ளி|வெள்ளிக்கிழமை/iu },
  { dow: 6, re: /\b(?:saturday|sat|shanivar|shaniwar)\b|शनिवार|சனி|சனிக்கிழமை/iu },
];

function extractDate(
  text: string,
  now?: Date | number | string
): Pick<ExtractedData, "date" | "rawDate" | "rawDateInvalidReason" | "shiftedFromSunday"> {
  // 1. Explicit ISO YYYY-MM-DD
  const isoMatch = ISO_DATE_RE.exec(text);
  if (isoMatch) {
    const rawDate = isoMatch[1];
    const check = validateReattemptDate(rawDate, now);
    if (check.valid && check.date) {
      return { date: check.date, rawDate };
    }
    return { rawDate, rawDateInvalidReason: check.reason ?? "format" };
  }

  const lower = text.toLowerCase();

  // 2. Explicit out-of-range relative hints
  if (
    /\b(?:next\s+week|after\s+a\s+week|next\s+month|agle\s+hafte|agle\s+mahine)\b/i.test(lower) ||
    /(?:अगले\s*हफ्ते|अगले\s*सप्ताह|अगले\s*महीने)/u.test(text) ||
    /(?:அடுத்த\s*வாரம்|அடுத்த\s*மாதம்)/u.test(text)
  ) {
    return { rawDateInvalidReason: "too_far" };
  }
  if (/\byesterday\b/i.test(lower) || /(?:बीता\s*कल|நேற்று)/u.test(text)) {
    return { rawDateInvalidReason: "past" };
  }

  // 3. Relative day offsets (check day-after-tomorrow / parso / நாளை மறுநாள் BEFORE tomorrow!)
  if (
    /\b(?:day\s+after\s+tomorrow|parso|parson|day\s+after)\b/i.test(lower) ||
    /परसों/u.test(text) ||
    /நாளை\s*மறுநாள்/u.test(text)
  ) {
    const resolved = resolveDayOffset(2, now);
    if (resolved.outOfRange) {
      return { rawDate: resolved.date, rawDateInvalidReason: "too_far" };
    }
    return {
      date: resolved.date,
      rawDate: resolved.date,
      shiftedFromSunday: resolved.shiftedFromSunday,
    };
  }

  if (
    /\b(?:tomorrow|tmrw|tmr|kal)\b/i.test(lower) ||
    /कल/u.test(text) ||
    /நாளை/u.test(text)
  ) {
    const resolved = resolveDayOffset(1, now);
    if (resolved.outOfRange) {
      return { rawDate: resolved.date, rawDateInvalidReason: "too_far" };
    }
    return {
      date: resolved.date,
      rawDate: resolved.date,
      shiftedFromSunday: resolved.shiftedFromSunday,
    };
  }

  if (/\b(?:today|aaj)\b/i.test(lower) || /आज/u.test(text) || /இன்று/u.test(text)) {
    const resolved = resolveDayOffset(0, now);
    return {
      date: resolved.date,
      rawDate: resolved.date,
      shiftedFromSunday: resolved.shiftedFromSunday,
    };
  }

  // 4. Named weekdays
  for (const entry of WEEKDAY_PATTERNS) {
    if (entry.re.test(text)) {
      const { date } = resolveWeekdayToDate(entry.dow, now);
      const check = validateReattemptDate(date, now);
      if (check.valid && check.date) {
        return { date: check.date, rawDate: date };
      }
      return { rawDate: date, rawDateInvalidReason: check.reason ?? "too_far" };
    }
  }

  return {};
}

function extractAddressFields(text: string): Pick<
  ExtractedData,
  "line1" | "landmark" | "city" | "pincode" | "rawInvalidPincode"
> {
  const out: Pick<
    ExtractedData,
    "line1" | "landmark" | "city" | "pincode" | "rawInvalidPincode"
  > = {};

  // Strip phone numbers before searching for pincodes so digits inside a phone don't collide
  const withoutPhones = text.replace(PHONE_DIGIT_10_RE, " ");

  const pinMatch = PINCODE_RE.exec(withoutPhones);
  if (pinMatch) {
    out.pincode = pinMatch[1];
  } else {
    const invalidPin = INVALID_PIN_AFTER_LABEL_RE.exec(withoutPhones);
    if (invalidPin) {
      out.rawInvalidPincode = invalidPin[1];
    } else if (/^\s*(\d{4,5}|\d{7,8})\s*$/.test(withoutPhones.trim())) {
      out.rawInvalidPincode = withoutPhones.trim();
    }
  }

  // Landmark extraction
  const lmMatch =
    /(?:landmark\s*[:=-]?\s*|near\s+|opposite\s+|opp\.?\s+|behind\s+|beside\s+|(?:ke\s+paas|ke\s+samne|ke\s+piche)\s*)([^,;\n.]{2,60})/i.exec(
      text
    ) ||
    /(?:लैंडमार्क\s*[:=-]?\s*|के\s*पास\s*|के\s*सामने\s*|के\s*पीछे\s*)([^,;\n।]{2,50})/u.exec(
      text
    ) ||
    /(?:அருகில்|எதிரில்|பின்புறம்)\s*([^,;\n.]{2,50})/u.exec(text);

  if (lmMatch) {
    let lm = lmMatch[1].trim();
    // Trim trailing pincode/pin label from landmark
    lm = lm
      .replace(/(?:\bpin\s*code|\bpincode|\bpin)?\s*[:=-]?\s*[1-9]\d{5}\s*$/i, "")
      .replace(/[,\s]+$/, "")
      .trim();
    if (lm.length >= 2) {
      out.landmark = lm;
    }
  }

  // Build line1 by stripping command prefixes, pincode, and landmark clause
  let candidate = text
    .replace(
      /^(?:please\s+|pls\s+|plz\s+|kripya\s+|कृपया\s*)?(?:update|change|deliver\s+to|new|my\s+new|updated|correct)?\s*(?:the\s+|my\s+)?(?:delivery\s+)?(?:address|pata|पता|முகவரி)\s*(?:is|to|ko|:|=|-)?\s*/i,
      ""
    )
    .trim();

  if (out.pincode) {
    candidate = candidate.replace(
      new RegExp(`(?:pin\\s*code|pincode|pin|पिन\\s*कोड|பின்)?\\s*[:=-]?\\s*${out.pincode}`, "i"),
      ""
    );
  }
  if (lmMatch) {
    candidate = candidate.replace(lmMatch[0], "");
  }
  candidate = candidate
    .replace(/\b(?:city|pin\s*code|pincode|pin)\s*[:=-]?\s*$/i, "")
    .replace(/^[,;:\-\s]+|[,;:\-\s]+$/g, "")
    .replace(/\s{2,}/g, " ")
    .trim();

  // If comma-separated segments remain, pick last short alpha word as city if plausible
  if (candidate.length >= 4) {
    const parts = candidate
      .split(",")
      .map((p) => p.trim())
      .filter((p) => p.length > 0);
    if (parts.length >= 2) {
      const last = parts[parts.length - 1];
      if (/^[A-Za-z\u0900-\u097F\u0B80-\u0BFF\s]{3,28}$/.test(last) && !/\d/.test(last)) {
        out.city = last;
        out.line1 = parts.slice(0, -1).join(", ");
      } else {
        out.line1 = parts.join(", ");
      }
    } else if (
      !/^(?:update|change|wrong|galat|badal|badlo|naya|पता|முகவரி)$/iu.test(candidate)
    ) {
      out.line1 = candidate;
    }
  }

  return out;
}

function isBareConfirm(text: string): boolean {
  const cleaned = text
    .toLowerCase()
    .replace(/[\p{Emoji_Presentation}\p{Extended_Pictographic}]/gu, "")
    .replace(/[.!?,;:'"()]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return false;
  // Exact single/short confirmations across EN, Hinglish, HI, TA
  if (
    /^(?:yes|y|yep|yup|yeah|ok|okay|k|sure|done|correct|right|looks good|confirm|confirmed|proceed|go ahead|do it|submit|haan|han|ha|ji|sahi|theek|thik|pakka|kardo|kar do|हाँ|हां|जी|सही|ठीक|पक्का|पुष्टि|ஆம்|சரி|சரிதான்|உறுதி)(?:\s+(?:please|confirm|confirmed|correct|right|go ahead|proceed|submit|hai|ji|haan|han|sahi|theek|thik|kardo|kar do|pakka|है|जी|हाँ|हां|सही|ठीक|पुष्टि|करें|करो|சரி|சரிதான்|உறுதி|செய்|ஆம்|நன்றி))?$/u.test(
      cleaned
    )
  ) {
    return true;
  }
  return /^(?:yes it is correct|yes that is correct|yes that s right|that works|looks right|all good|haan ji sahi hai|ji haan sahi hai|haan sahi hai|haan theek hai|haan thik hai|haan kar do|ji haan kar do|हाँ जी सही है|जी हाँ सही है|हाँ सही है|हाँ ठीक है|हाँ पुष्टि करें|ஆம் அது சரி|ஆம் சரி உறுதி|ஆம் உறுதி செய்)$/u.test(
    cleaned
  );
}

function isBareEdit(text: string): boolean {
  const cleaned = text
    .toLowerCase()
    .replace(/[.!?,;:'"()]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return /^(?:edit|change|modify|wrong|galat|galat hai|badlo|badalna hai|update|बदलें|बदलो|गलत|மாற்று|தவறு)$/u.test(
    cleaned
  );
}

function isBareCancelPending(text: string): boolean {
  const cleaned = text
    .toLowerCase()
    .replace(/[.!?,;:'"()]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return /^(?:cancel|no|nope|nah|n|wait|hold on|stop that|mat karo|nahi|nhi|rehne do|nahi chahiye pending|नहीं|रुको|रुकिए|रद्द करें|இல்லை|வேண்டாம்|காத்திரு)$/u.test(
    cleaned
  );
}

/**
 * Deterministic multilingual extractor covering safety rules, opt-out, abuse,
 * no-promise, off-topic, not-ordered, refusal, prepaid, address, and reattempt.
 */
export function deterministicExtract(
  text: string,
  currentState: ConversationState,
  hasPendingAction: boolean,
  now?: Date | number | string
): ExtractionResult {
  const trimmed = (text ?? "").trim();
  if (!trimmed) {
    return { intent: "unclear", extracted: {}, costInr: 0, usedLlm: false, confident: false };
  }

  // 1a. Exact explicit opt-out keyword (highest legal priority)
  const lowerTrim = trimmed.toLowerCase();
  if (
    /^(stop|unsubscribe|opt[\s-]?out|dnd)[.!?\s]*$/i.test(lowerTrim) ||
    /^(स्टॉप|நிறுத்து|நிறுத்துங்கள்)[.!?\s]*$/u.test(trimmed)
  ) {
    return { intent: "opt_out", extracted: {}, costInr: 0, usedLlm: false, confident: true };
  }

  // 2. Not-ordered check BEFORE abuse (so "didn't order, is this a scam?" stays not_ordered)
  if (matchesNotOrdered(trimmed)) {
    return {
      intent: "not_ordered",
      extracted: { reason: "customer_did_not_order" },
      costInr: 0,
      usedLlm: false,
      confident: true,
    };
  }

  // 3. Abuse -> polite close (NO RTO assumed!) — checked before phrase opt-out so insults with "stop calling" close politely
  if (matchesAbuse(trimmed)) {
    return { intent: "abuse", extracted: {}, costInr: 0, usedLlm: false, confident: true };
  }

  // 1b. Phrase-based opt-out (e.g. "stop messaging me", "message mat bhejo")
  if (matchesOptOut(trimmed)) {
    return { intent: "opt_out", extracted: {}, costInr: 0, usedLlm: false, confident: true };
  }

  // 4. Refunds / discounts / free delivery -> no-promise deflection
  if (matchesNoPromise(trimmed)) {
    return { intent: "no_promise", extracted: {}, costInr: 0, usedLlm: false, confident: true };
  }

  // 5. Explicit request for human agent
  if (matchesHumanHandoff(trimmed)) {
    return { intent: "human_handoff", extracted: {}, costInr: 0, usedLlm: false, confident: true };
  }

  // 6. Pending confirmation controls (bare yes / edit / cancel)
  const awaitingConfirm =
    hasPendingAction ||
    currentState === "awaiting_confirmation" ||
    currentState === "awaiting_prepaid_confirm" ||
    currentState === "awaiting_rto_confirm" ||
    currentState === "awaiting_no_order_confirm";

  if (awaitingConfirm) {
    if (isBareConfirm(trimmed)) {
      return { intent: "confirm", extracted: {}, costInr: 0, usedLlm: false, confident: true };
    }
    if (isBareEdit(trimmed)) {
      return { intent: "edit", extracted: {}, costInr: 0, usedLlm: false, confident: true };
    }
    if (isBareCancelPending(trimmed)) {
      return {
        intent: "cancel_pending",
        extracted: {},
        costInr: 0,
        usedLlm: false,
        confident: true,
      };
    }
  }

  // 7. Off-topic redirect (when no delivery context exists)
  if (matchesOffTopic(trimmed)) {
    return { intent: "off_topic", extracted: {}, costInr: 0, usedLlm: false, confident: true };
  }

  // 8. Parse structured signals
  const dateInfo = extractDate(trimmed, now);
  const slot = extractSlot(trimmed);
  const addrInfo = extractAddressFields(trimmed);
  const explicitPrepaid = matchesExplicitPrepaid(trimmed);
  const cashNotReady = matchesCashNotReady(trimmed);
  const hasAddressVerb = matchesAddressIntent(trimmed);
  const hasReattemptVerb = matchesReattemptVerb(trimmed);
  const hasRefusal = matchesRefusalRto(trimmed);

  // 9. Explicit prepaid request takes precedence over generic refusal/reattempt when asking for link/UPI
  if (explicitPrepaid) {
    return {
      intent: "prepaid",
      extracted: { date: dateInfo.date, slot },
      costInr: 0,
      usedLlm: false,
      confident: true,
    };
  }

  // 10. Address update (when address words, pincode, or currently awaiting address)
  if (
    addrInfo.pincode ||
    addrInfo.rawInvalidPincode ||
    hasAddressVerb ||
    (currentState === "awaiting_address" && trimmed.length >= 4 && !hasRefusal && !dateInfo.date)
  ) {
    // Only avoid misclassifying a pure date/slot like "tomorrow morning"
    if (addrInfo.pincode || addrInfo.rawInvalidPincode || hasAddressVerb || !slot) {
      return {
        intent: "address_update",
        extracted: {
          line1: addrInfo.line1,
          landmark: addrInfo.landmark,
          city: addrInfo.city,
          pincode: addrInfo.pincode,
          rawInvalidPincode: addrInfo.rawInvalidPincode,
        },
        costInr: 0,
        usedLlm: false,
        confident: Boolean(addrInfo.pincode || addrInfo.rawInvalidPincode || hasAddressVerb),
      };
    }
  }

  // 11. Cash not ready without online payment request:
  // Only treat as reattempt if there is an unambiguous requested date/slot (not unavailability!).
  const unavailableOrQuestion = matchesDateUnavailabilityOrQuestion(trimmed);
  if (cashNotReady) {
    if (!unavailableOrQuestion && (dateInfo.date || dateInfo.rawDateInvalidReason || slot)) {
      return {
        intent: "reattempt",
        extracted: { ...dateInfo, slot },
        costInr: 0,
        usedLlm: false,
        confident: true,
      };
    }
    return { intent: "prepaid", extracted: {}, costInr: 0, usedLlm: false, confident: true };
  }

  // 12. Refusal / RTO request (wait: if customer also provided an affirmative date/slot to reschedule, prefer reattempt!)
  if (hasRefusal && (unavailableOrQuestion || (!dateInfo.date && !slot))) {
    return {
      intent: "refuse_rto",
      extracted: { reason: "customer_requested" },
      costInr: 0,
      usedLlm: false,
      confident: true,
    };
  }

  // 12b. Unavailability / uncertainty / options question (e.g. "I might be travelling tomorrow, what are my options?",
  // "I won't be home tomorrow"). NEVER assume the mentioned date is the requested delivery date!
  // Mark confident: false so Gemini fallback can disambiguate when GEMINI_API_KEY is configured.
  if (unavailableOrQuestion) {
    return {
      intent: "unclear",
      extracted: { reason: "unavailable_or_options" },
      costInr: 0,
      usedLlm: false,
      confident: false,
    };
  }

  // 7b. Mixed delivery + external/weather question (e.g. "Will the rain affect my delivery tomorrow?")
  // Never treat as a reschedule request or call Gemini — clarify delivery intent safely.
  if (
    hasAnyDeliveryContext(trimmed) &&
    hasOffTopicSignal(trimmed) &&
    !hasPositiveScheduleIntent(trimmed)
  ) {
    return {
      intent: "unclear",
      extracted: { reason: "delivery_question" },
      costInr: 0,
      usedLlm: false,
      confident: true,
    };
  }

  // 13. Reattempt / reschedule (state- and intent-aware — bare time words in questions never trigger!)
  const hasScheduleSignal =
    hasReattemptVerb ||
    currentState === "awaiting_slot" ||
    hasPositiveScheduleIntent(trimmed) ||
    isBareDateOrSlotReply(trimmed);

  if (
    (dateInfo.date || dateInfo.rawDateInvalidReason || slot || hasReattemptVerb) &&
    hasScheduleSignal
  ) {
    return {
      intent: "reattempt",
      extracted: {
        date: dateInfo.date,
        rawDate: dateInfo.rawDate,
        rawDateInvalidReason: dateInfo.rawDateInvalidReason,
        shiftedFromSunday: dateInfo.shiftedFromSunday,
        slot,
      },
      costInr: 0,
      usedLlm: false,
      confident: true,
    };
  }

  return {
    intent: "unclear",
    extracted: {},
    costInr: 0,
    usedLlm: false,
    confident: false,
  };
}

// --- Gemini 2.5 Flash Structured Fallback (only when ambiguous + API key present) ---

const GEMINI_MODEL = "gemini-3.5-flash-lite";
// Approximate conservative cost per 1M tokens in INR (~₹86/USD; Flash $0.15 in / $0.60 out)
const INPUT_INR_PER_TOKEN = (0.15 * 86) / 1_000_000;
const OUTPUT_INR_PER_TOKEN = (0.60 * 86) / 1_000_000;

function estimateCostInr(promptTokens: number, outputTokens: number): number {
  const raw = promptTokens * INPUT_INR_PER_TOKEN + outputTokens * OUTPUT_INR_PER_TOKEN;
  // Floor at 0.01 INR per live call so cost telemetry is never hidden as zero
  return Math.max(0.01, Math.round(raw * 10000) / 10000);
}

const VALID_INTENTS = new Set<ExtractedIntent>([
  "opt_out",
  "abuse",
  "no_promise",
  "off_topic",
  "human_handoff",
  "not_ordered",
  "refuse_rto",
  "prepaid",
  "reattempt",
  "address_update",
  "confirm",
  "edit",
  "cancel_pending",
  "unclear",
]);

const VALID_SLOTS = new Set<DeliverySlot>(["morning", "afternoon", "evening"]);

export async function extractTurn(opts: ExtractTurnOptions): Promise<ExtractionResult> {
  const det = deterministicExtract(
    opts.text,
    opts.currentState,
    opts.hasPendingAction,
    opts.now
  );

  // Return immediately on confident deterministic match or when LLM is disabled/unavailable
  const apiKey = opts.env?.GEMINI_API_KEY?.trim();
  if (det.confident || !apiKey || opts.allowLlm === false) {
    return det;
  }

  // Never send raw phone numbers, emails, names, street lines, UPI/cards, or API keys
  const scrubbedText = scrubForLlm(opts.text, opts.shipment);
  if (!scrubbedText) {
    return det;
  }

  try {
    const ai = new GoogleGenAI({ apiKey });
    const prompt = [
      "Classify this courier NDR customer message into ONE intent and extract optional structured fields.",
      "CRITICAL SAFETY RULE: Distinguish a DESIRED delivery date from a date when the customer says they are unavailable, travelling, busy, uncertain ('might', 'maybe'), won't be home, or asking 'what are my options?'. For an unavailable/uncertain date, DO NOT put it in date_offset or date_iso; leave date_offset/date_iso omitted and set reason='unavailable_or_options'.",
      "Use intent='no_promise' ONLY for refund, discount, fee-waiver, cashback, or free-delivery requests; use intent='unclear' for ambiguous availability or neighbor-pickup uncertainty.",
      `Current conversation state: ${opts.currentState}. Has pending action: ${opts.hasPendingAction}.`,
      `Detected language: ${opts.language}.`,
      "Never invent data not present in the message. Return JSON matching the schema.",
      `Message: ${scrubbedText}`,
    ].join("\n");

    let timer: ReturnType<typeof setTimeout> | undefined;
    const response = await Promise.race([
      ai.models.generateContent({
      model: GEMINI_MODEL,
      contents: prompt,
      config: {
        temperature: 0.1,
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            intent: {
              type: Type.STRING,
              enum: [
                "opt_out",
                "abuse",
                "no_promise",
                "off_topic",
                "human_handoff",
                "not_ordered",
                "refuse_rto",
                "prepaid",
                "reattempt",
                "address_update",
                "confirm",
                "edit",
                "cancel_pending",
                "unclear",
              ],
            },
            date_offset: {
              type: Type.INTEGER,
              description: "Day offset from today if mentioned (0=today, 1=tomorrow, 2=day after), else omit.",
            },
            date_iso: {
              type: Type.STRING,
              description: "YYYY-MM-DD if explicit date mentioned.",
            },
            slot: {
              type: Type.STRING,
              enum: ["morning", "afternoon", "evening"],
            },
            pincode: {
              type: Type.STRING,
              description: "6-digit Indian PIN code if explicitly present.",
            },
            reason: {
              type: Type.STRING,
            },
          },
          required: ["intent"],
        },
      },
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Gemini fallback timeout")), 12000);
      }),
    ]).finally(() => {
      if (timer) clearTimeout(timer);
    });

    const usage = response.usageMetadata;
    const promptTokens = usage?.promptTokenCount ?? Math.ceil(prompt.length / 4);
    const outputTokens = usage?.candidatesTokenCount ?? 60;
    const costInr = estimateCostInr(promptTokens, outputTokens);

    const rawJson = response.text?.trim();
    if (!rawJson) {
      return { ...det, costInr, usedLlm: true, model: GEMINI_MODEL };
    }

    const parsed = JSON.parse(rawJson) as {
      intent?: string;
      date_offset?: number;
      date_iso?: string;
      slot?: string;
      pincode?: string;
      reason?: string;
    };

    const intent: ExtractedIntent = VALID_INTENTS.has(parsed.intent as ExtractedIntent)
      ? (parsed.intent as ExtractedIntent)
      : "unclear";

    const extracted: ExtractedData = {};
    if (typeof parsed.date_iso === "string" && ISO_DATE_RE.test(parsed.date_iso)) {
      const check = validateReattemptDate(parsed.date_iso, opts.now);
      if (check.valid && check.date) {
        extracted.date = check.date;
      } else {
        extracted.rawDate = parsed.date_iso;
        extracted.rawDateInvalidReason = check.reason ?? "format";
      }
    } else if (typeof parsed.date_offset === "number" && Number.isInteger(parsed.date_offset)) {
      const resolved = resolveDayOffset(parsed.date_offset, opts.now);
      if (resolved.outOfRange) {
        extracted.rawDateInvalidReason = parsed.date_offset < 0 ? "past" : "too_far";
      } else {
        extracted.date = resolved.date;
        extracted.shiftedFromSunday = resolved.shiftedFromSunday;
      }
    }

    if (typeof parsed.slot === "string" && VALID_SLOTS.has(parsed.slot as DeliverySlot)) {
      extracted.slot = parsed.slot as DeliverySlot;
    }

    if (typeof parsed.pincode === "string" && /^\d{6}$/.test(parsed.pincode)) {
      extracted.pincode = parsed.pincode;
    }

    if (typeof parsed.reason === "string" && parsed.reason.trim()) {
      extracted.reason = parsed.reason.trim().slice(0, 120);
    }

    // Deterministic safety check: if the original message expresses unavailability/uncertainty/question
    // without an explicit alternative delivery request ("instead", "deliver on ..."), strip any date/slot
    // the LLM might have extracted for the unavailable day!
    const unavailableFlag = matchesDateUnavailabilityOrQuestion(opts.text);
    if (unavailableFlag && !hasExplicitContrastiveSchedule(opts.text)) {
      if (intent === "reattempt" || extracted.date || extracted.slot) {
        delete extracted.date;
        delete extracted.slot;
        delete extracted.rawDate;
        delete extracted.rawDateInvalidReason;
        delete extracted.shiftedFromSunday;
        extracted.reason = "unavailable_or_options";
      }
      return {
        intent: intent === "reattempt" ? "unclear" : intent,
        extracted,
        costInr,
        usedLlm: true,
        confident: false,
        model: GEMINI_MODEL,
      };
    }

    return {
      intent,
      extracted,
      costInr,
      usedLlm: true,
      confident: intent !== "unclear",
      model: GEMINI_MODEL,
    };
  } catch {
    // Graceful fallback: never fail a customer turn because Gemini errored
    return det;
  }
}

import type { DeliverySlot, NdrReasonCode, ShipmentStatus, SupportedLanguage } from "@shared/contracts";

export interface UiStrings {
  // Header & navigation
  opsView: string;
  switchCase: string;
  demoCasesTitle: string;
  demoCasesEmpty: string;
  close: string;
  languageLabel: string;
  langAuto: string;
  langDetectedHint: (langName: string) => string;
  attemptPrefix: string;
  codLabel: string;
  prepaidLabel: string;
  failedContextPrefix: string;

  // Status labels
  statusLabels: Record<ShipmentStatus, string>;
  reasonLabels: Record<string, string>;

  // Chat stream & composer
  senderBot: string;
  senderCustomer: string;
  senderOps: string;
  senderSystem: string;
  composerPlaceholder: string;
  composerDisabledOptOut: string;
  composerDisabledPaused: string;
  sendLabel: string;
  loadingChat: string;
  noCaseSelectedTitle: string;
  noCaseSelectedBody: string;
  pickDemoCase: string;
  enterAwbPlaceholder: string;
  openAwb: string;

  // Quick action triggers in dock
  actionPickDate: string;
  actionFixAddress: string;
  actionSwitchPrepaid: string;
  actionKeepCod: string;
  actionNeedHelp: string;

  // Reschedule sheet
  rescheduleTitle: string;
  rescheduleReviewTitle: string;
  rescheduleSubtitle: string;
  selectDateLabel: string;
  selectSlotLabel: string;
  sundayNote: string;
  slots: Record<DeliverySlot, { title: string; window: string }>;
  reviewButton: string;
  confirmReattemptButton: string;
  editButton: string;
  cancelButton: string;
  summaryDate: string;
  summarySlot: string;
  summaryAddress: string;
  summaryAction: string;
  noDatesAvailable: string;

  // Pending action confirmation card
  pendingActionTitle: string;
  pendingActionHint: string;
  confirmButton: string;
  confirmPrepaidButton: string;
  confirmRtoButton: string;
  actionTypeLabels: Record<string, string>;

  // Address sheet
  addressTitle: string;
  addressSubtitle: string;
  fieldLine1: string;
  fieldLandmark: string;
  fieldCity: string;
  fieldPincode: string;
  checkPinButton: string;
  checkingPin: string;
  pinFormatError: string;
  pinServiceable: string;
  pinUnserviceable: string;
  pinCheckRequired: string;
  line1Required: string;
  cityRequired: string;
  confirmAddressButton: string;

  // Payment link card
  paymentLinkTitle: string;
  paymentLinkBody: string;
  paymentLinkNote: string;

  // Status banners
  bannerPendingTitle: string;
  bannerPendingBody: string;
  bannerConfirmedReattemptTitle: string;
  bannerConfirmedAddressTitle: string;
  bannerConfirmedPrepaidTitle: string;
  bannerConfirmedNotDeliveredNote: string;
  bannerConfirmedRtoTitle: string;
  bannerConfirmedRtoBody: string;
  bannerRetryTitle: string;
  bannerRetryBody: string;
  retryButton: string;
  bannerHandoffTitle: string;
  bannerHandoffBody: string;
  bannerOptOutTitle: string;
  bannerOptOutBody: string;
  bannerClosedTitle: string;
  bannerClosedBody: string;
  errorLoadPrefix: string;
}

const EN: UiStrings = {
  opsView: "Ops view",
  switchCase: "Cases",
  demoCasesTitle: "Select a delivery case",
  demoCasesEmpty: "No NDR cases available yet. Poll TMS from the Ops Console.",
  close: "Close",
  languageLabel: "Language",
  langAuto: "Auto",
  langDetectedHint: (l) => `Detected: ${l}`,
  attemptPrefix: "Attempt",
  codLabel: "COD",
  prepaidLabel: "Prepaid",
  failedContextPrefix: "Failed delivery",

  statusLabels: {
    open: "Action needed",
    contacted: "Awaiting reply",
    pending_confirmation: "Confirm choice",
    pending_write: "Pending carrier",
    resolved_reattempt: "Scheduled",
    resolved_address: "Address updated",
    resolved_prepaid: "Prepaid ready",
    resolved_rto: "RTO queued",
    opted_out: "Opted out",
    escalated: "Human handoff",
    closed_polite: "Closed",
  },
  reasonLabels: {
    CUSTOMER_NOT_REACHABLE: "Delivery attempted — customer unavailable",
    ADDRESS_ISSUE: "Delivery attempted — address issue",
    FUTURE_DELIVERY_REQUESTED: "Customer requested a later date",
    CUSTOMER_REFUSED: "Delivery declined at doorstep",
    COD_NOT_READY: "Cash on delivery not ready",
  },

  senderBot: "Dellivery Assistant",
  senderCustomer: "You",
  senderOps: "Ops Specialist",
  senderSystem: "Update",
  composerPlaceholder: "Reply or type STOP to opt out",
  composerDisabledOptOut: "Updates paused after STOP.",
  composerDisabledPaused: "Write a message to our support specialist…",
  sendLabel: "Send message",
  loadingChat: "Loading shipment conversation…",
  noCaseSelectedTitle: "Pick a delivery case",
  noCaseSelectedBody: "Open a demo NDR case or enter an AWB tracking ID to start.",
  pickDemoCase: "Browse demo cases",
  enterAwbPlaceholder: "Enter AWB (e.g. DLV-...)",
  openAwb: "Open",

  actionPickDate: "Pick a new date",
  actionFixAddress: "Fix address",
  actionSwitchPrepaid: "Switch to prepaid",
  actionKeepCod: "Keep COD & pick date",
  actionNeedHelp: "Ask ops for help",

  rescheduleTitle: "Pick a day and time window",
  rescheduleReviewTitle: "Review new delivery window",
  rescheduleSubtitle: "Confirm below before we update the carrier.",
  selectDateLabel: "Delivery date (IST)",
  selectSlotLabel: "Time slot",
  sundayNote: "Sundays excluded",
  slots: {
    morning: { title: "Morning", window: "9 AM–1 PM" },
    afternoon: { title: "Afternoon", window: "1–5 PM" },
    evening: { title: "Evening", window: "5–9 PM" },
  },
  reviewButton: "Review re-attempt",
  confirmReattemptButton: "Confirm re-attempt",
  editButton: "Edit",
  cancelButton: "Cancel",
  summaryDate: "Date",
  summarySlot: "Time slot",
  summaryAddress: "Address",
  summaryAction: "Action",
  noDatesAvailable: "No delivery dates available.",

  pendingActionTitle: "Please confirm before updating carrier",
  pendingActionHint: "Nothing is saved to the carrier until you confirm.",
  confirmButton: "Confirm",
  confirmPrepaidButton: "Confirm switch to prepaid",
  confirmRtoButton: "Confirm return to origin",
  actionTypeLabels: {
    reattempt: "Re-attempt delivery",
    address: "Update delivery address",
    payment_mode: "Switch COD to prepaid",
    rto: "Return to origin (RTO)",
    opt_out: "Opt out of updates",
  },

  addressTitle: "Correct delivery address",
  addressSubtitle: "Add a clear house number or landmark so the rider can find you.",
  fieldLine1: "Address line / house number",
  fieldLandmark: "Landmark",
  fieldCity: "City",
  fieldPincode: "6-digit PIN",
  checkPinButton: "Check PIN",
  checkingPin: "Checking…",
  pinFormatError: "Enter a valid 6-digit PIN code (numbers only).",
  pinServiceable: "PIN code is serviceable.",
  pinUnserviceable: "This PIN isn’t serviceable right now. Check it or ask ops for help.",
  pinCheckRequired: "Click “Check PIN” to verify serviceability before saving.",
  line1Required: "Please enter the house number or street address.",
  cityRequired: "Please enter the city.",
  confirmAddressButton: "Confirm updated address",

  paymentLinkTitle: "Prepaid payment link (placeholder)",
  paymentLinkBody: "Use this link to pay securely. No card or bank details are collected in this chat.",
  paymentLinkNote: "Scheduled — not yet delivered.",

  bannerPendingTitle: "Sending update to carrier…",
  bannerPendingBody: "Waiting for confirmation from the carrier system. Please do not submit again.",
  bannerConfirmedReattemptTitle: "Re-attempt scheduled",
  bannerConfirmedAddressTitle: "Address updated for next attempt",
  bannerConfirmedPrepaidTitle: "Switched to prepaid link",
  bannerConfirmedNotDeliveredNote: "Scheduled — not yet delivered.",
  bannerConfirmedRtoTitle: "Return to origin (RTO) queued",
  bannerConfirmedRtoBody: "We won’t attempt delivery again. Ops may verify with the sender.",
  bannerRetryTitle: "Couldn’t confirm with the carrier yet",
  bannerRetryBody: "Your update is saved safely and needs a retry. Nothing is double-booked.",
  retryButton: "Retry",
  bannerHandoffTitle: "Handed off to operations",
  bannerHandoffBody: "The automated assistant is paused while an ops specialist handles your case. You can keep sending messages here and replies will appear live.",
  bannerOptOutTitle: "Updates paused",
  bannerOptOutBody: "You won’t receive further delivery messages for this shipment.",
  bannerClosedTitle: "Conversation closed",
  bannerClosedBody: "No return-to-origin was triggered. Reach out to ops if you still need help.",
  errorLoadPrefix: "Something went wrong",
};

const HINGLISH: UiStrings = {
  opsView: "Ops view",
  switchCase: "Cases",
  demoCasesTitle: "Delivery case chunein",
  demoCasesEmpty: "Abhi koi NDR case nahi hai. Ops Console se TMS poll karein.",
  close: "Band karein",
  languageLabel: "Language",
  langAuto: "Auto",
  langDetectedHint: (l) => `Detected: ${l}`,
  attemptPrefix: "Attempt",
  codLabel: "COD",
  prepaidLabel: "Prepaid",
  failedContextPrefix: "Delivery fail hui",

  statusLabels: {
    open: "Action chahiye",
    contacted: "Reply ka wait",
    pending_confirmation: "Confirm karein",
    pending_write: "Carrier pending",
    resolved_reattempt: "Scheduled",
    resolved_address: "Address update",
    resolved_prepaid: "Prepaid ready",
    resolved_rto: "RTO queued",
    opted_out: "Opted out",
    escalated: "Ops handoff",
    closed_polite: "Band kiya",
  },
  reasonLabels: {
    CUSTOMER_NOT_REACHABLE: "Delivery try hui — koi available nahi tha",
    ADDRESS_ISSUE: "Delivery try hui — address mein dikkat",
    FUTURE_DELIVERY_REQUESTED: "Aapne baad ki date maangi thi",
    CUSTOMER_REFUSED: "Darwaze par parcel decline hua",
    COD_NOT_READY: "COD cash ready nahi tha",
  },

  senderBot: "Dellivery Assistant",
  senderCustomer: "Aap",
  senderOps: "Ops Specialist",
  senderSystem: "Update",
  composerPlaceholder: "Reply likhein ya opt out ke liye STOP bhejein",
  composerDisabledOptOut: "STOP ke baad updates band hain.",
  composerDisabledPaused: "Support specialist ko message likhein…",
  sendLabel: "Message bhejein",
  loadingChat: "Shipment chat load ho rahi hai…",
  noCaseSelectedTitle: "Koi delivery case chunein",
  noCaseSelectedBody: "Demo NDR case kholein ya AWB tracking ID dalein.",
  pickDemoCase: "Demo cases dekhein",
  enterAwbPlaceholder: "AWB dalein (jaise DLV-...)",
  openAwb: "Kholein",

  actionPickDate: "Nayi date chunein",
  actionFixAddress: "Address theek karein",
  actionSwitchPrepaid: "Prepaid mein badlein",
  actionKeepCod: "COD rakhein & date chunein",
  actionNeedHelp: "Ops se madad maangein",

  rescheduleTitle: "Naya din aur time slot chunein",
  rescheduleReviewTitle: "Naya delivery window check karein",
  rescheduleSubtitle: "Carrier ko update bhejne se pehle confirm karein.",
  selectDateLabel: "Delivery date (IST)",
  selectSlotLabel: "Time slot",
  sundayNote: "Sunday chhod kar",
  slots: {
    morning: { title: "Subah", window: "9 AM–1 PM" },
    afternoon: { title: "Dopahar", window: "1–5 PM" },
    evening: { title: "Shaam", window: "5–9 PM" },
  },
  reviewButton: "Details check karein",
  confirmReattemptButton: "Re-attempt confirm karein",
  editButton: "Edit",
  cancelButton: "Cancel",
  summaryDate: "Date",
  summarySlot: "Time slot",
  summaryAddress: "Address",
  summaryAction: "Action",
  noDatesAvailable: "Abhi koi delivery date available nahi hai.",

  pendingActionTitle: "Carrier update se pehle confirm karein",
  pendingActionHint: "Jab tak aap confirm nahi karenge, carrier mein save nahi hoga.",
  confirmButton: "Confirm",
  confirmPrepaidButton: "Prepaid switch confirm karein",
  confirmRtoButton: "RTO confirm karein",
  actionTypeLabels: {
    reattempt: "Dobara delivery attempt",
    address: "Address update",
    payment_mode: "COD se prepaid switch",
    rto: "Return to origin (RTO)",
    opt_out: "Updates band karein",
  },

  addressTitle: "Delivery address theek karein",
  addressSubtitle: "Saaf house number ya landmark dalein taaki rider aasaani se pahunch sake.",
  fieldLine1: "Address line / house number",
  fieldLandmark: "Landmark",
  fieldCity: "City",
  fieldPincode: "6-digit PIN",
  checkPinButton: "PIN check karein",
  checkingPin: "Check ho raha…",
  pinFormatError: "Sahi 6-digit numeric PIN code dalein.",
  pinServiceable: "Ye PIN serviceable hai.",
  pinUnserviceable: "Ye PIN abhi serviceable nahi hai. Dobara check karein ya ops se baat karein.",
  pinCheckRequired: "Save karne se pehle “PIN check karein” dabayein.",
  line1Required: "House number ya street address dalein.",
  cityRequired: "City ka naam dalein.",
  confirmAddressButton: "Address confirm karein",

  paymentLinkTitle: "Prepaid payment link (placeholder)",
  paymentLinkBody: "Is link se secure payment karein. Yahan chat mein koi card ya bank detail nahi li jaati.",
  paymentLinkNote: "Scheduled — abhi deliver nahi hua hai.",

  bannerPendingTitle: "Carrier ko update bhej rahe hain…",
  bannerPendingBody: "Carrier system se confirmation ka wait hai. Dobara submit na karein.",
  bannerConfirmedReattemptTitle: "Re-attempt schedule ho gaya",
  bannerConfirmedAddressTitle: "Agli attempt ke liye address update ho gaya",
  bannerConfirmedPrepaidTitle: "Prepaid link ready hai",
  bannerConfirmedNotDeliveredNote: "Scheduled — abhi deliver nahi hua hai.",
  bannerConfirmedRtoTitle: "Return to origin (RTO) queue hua",
  bannerConfirmedRtoBody: "Ab dobara delivery try nahi hogi. Ops team sender se verify kar sakti hai.",
  bannerRetryTitle: "Abhi carrier se confirm nahi hua",
  bannerRetryBody: "Aapka update safely saved hai aur retry chahiye. Double-booking nahi hogi.",
  retryButton: "Retry",
  bannerHandoffTitle: "Operations team ko handoff hua",
  bannerHandoffBody: "Automated assistant paused hai aur ops specialist aapka case dekh rahe hain. Aap yahan message bhej sakte hain — reply live dikhega.",
  bannerOptOutTitle: "Updates band ho gaye",
  bannerOptOutBody: "Is shipment ke liye aage koi delivery message nahi aayega.",
  bannerClosedTitle: "Chat band ki gayi",
  bannerClosedBody: "Koi return-to-origin trigger nahi hua. Madad chahiye toh ops se sampark karein.",
  errorLoadPrefix: "Kuch gadbad hui",
};

const HI: UiStrings = {
  opsView: "ऑप्स व्यू",
  switchCase: "केस",
  demoCasesTitle: "डिलीवरी केस चुनें",
  demoCasesEmpty: "अभी कोई NDR केस उपलब्ध नहीं है। ऑप्स कंसोल से TMS पोल करें।",
  close: "बंद करें",
  languageLabel: "भाषा",
  langAuto: "ऑटो",
  langDetectedHint: (l) => `पहचानी गई भाषा: ${l}`,
  attemptPrefix: "प्रयास",
  codLabel: "COD",
  prepaidLabel: "प्रीपेड",
  failedContextPrefix: "डिलीवरी विफल",

  statusLabels: {
    open: "कार्रवाई ज़रूरी",
    contacted: "जवाब की प्रतीक्षा",
    pending_confirmation: "पुष्टि करें",
    pending_write: "कैरियर लंबित",
    resolved_reattempt: "शेड्यूल किया गया",
    resolved_address: "पता अपडेट हुआ",
    resolved_prepaid: "प्रीपेड तैयार",
    resolved_rto: "RTO कतार में",
    opted_out: "ऑप्ट-आउट",
    escalated: "ऑप्स हैंडऑफ़",
    closed_polite: "बंद",
  },
  reasonLabels: {
    CUSTOMER_NOT_REACHABLE: "डिलीवरी प्रयास हुआ — कोई उपलब्ध नहीं था",
    ADDRESS_ISSUE: "डिलीवरी प्रयास हुआ — पते में समस्या",
    FUTURE_DELIVERY_REQUESTED: "ग्राहक ने बाद की तारीख माँगी",
    CUSTOMER_REFUSED: "दरवाज़े पर डिलीवरी अस्वीकार हुई",
    COD_NOT_READY: "नकद राशि (COD) तैयार नहीं थी",
  },

  senderBot: "Dellivery सहायक",
  senderCustomer: "आप",
  senderOps: "ऑप्स विशेषज्ञ",
  senderSystem: "अपडेट",
  composerPlaceholder: "जवाब लिखें या बंद करने के लिए STOP भेजें",
  composerDisabledOptOut: "STOP के बाद अपडेट बंद हैं।",
  composerDisabledPaused: "सपोर्ट विशेषज्ञ को संदेश लिखें…",
  sendLabel: "संदेश भेजें",
  loadingChat: "शिपमेंट बातचीत लोड हो रही है…",
  noCaseSelectedTitle: "एक डिलीवरी केस चुनें",
  noCaseSelectedBody: "डेमो NDR केस खोलें या AWB ट्रैकिंग आईडी दर्ज करें।",
  pickDemoCase: "डेमो केस देखें",
  enterAwbPlaceholder: "AWB दर्ज करें (जैसे DLV-...)",
  openAwb: "खोलें",

  actionPickDate: "नई तारीख चुनें",
  actionFixAddress: "पता सुधारें",
  actionSwitchPrepaid: "प्रीपेड में बदलें",
  actionKeepCod: "COD रखें और तारीख चुनें",
  actionNeedHelp: "ऑप्स से मदद लें",

  rescheduleTitle: "दिन और समय स्लॉट चुनें",
  rescheduleReviewTitle: "नए डिलीवरी समय की समीक्षा करें",
  rescheduleSubtitle: "कैरियर को अपडेट भेजने से पहले नीचे पुष्टि करें।",
  selectDateLabel: "डिलीवरी तारीख (IST)",
  selectSlotLabel: "समय स्लॉट",
  sundayNote: "रविवार छोड़कर",
  slots: {
    morning: { title: "सुबह", window: "9 AM–1 PM" },
    afternoon: { title: "दोपहर", window: "1–5 PM" },
    evening: { title: "शाम", window: "5–9 PM" },
  },
  reviewButton: "समीक्षा करें",
  confirmReattemptButton: "री-अटेम्प्ट की पुष्टि करें",
  editButton: "बदलें",
  cancelButton: "रद्द करें",
  summaryDate: "तारीख",
  summarySlot: "समय स्लॉट",
  summaryAddress: "पता",
  summaryAction: "कार्रवाई",
  noDatesAvailable: "कोई डिलीवरी तारीख उपलब्ध नहीं है।",

  pendingActionTitle: "कैरियर अपडेट से पहले पुष्टि करें",
  pendingActionHint: "जब तक आप पुष्टि नहीं करेंगे, कैरियर में कुछ सेव नहीं होगा।",
  confirmButton: "पुष्टि करें",
  confirmPrepaidButton: "प्रीपेड स्विच की पुष्टि करें",
  confirmRtoButton: "वापसी (RTO) की पुष्टि करें",
  actionTypeLabels: {
    reattempt: "दोबारा डिलीवरी प्रयास",
    address: "पता अपडेट करें",
    payment_mode: "COD से प्रीपेड स्विच",
    rto: "रिटर्न टू ओरिजिन (RTO)",
    opt_out: "अपडेट बंद करें",
  },

  addressTitle: "डिलीवरी पता सुधारें",
  addressSubtitle: "सही मकान नंबर या लैंडमार्क लिखें ताकि राइडर आसानी से पहुँच सके।",
  fieldLine1: "पता / मकान नंबर",
  fieldLandmark: "लैंडमार्क",
  fieldCity: "शहर",
  fieldPincode: "6 अंकों का PIN",
  checkPinButton: "PIN जाँचें",
  checkingPin: "जाँच जारी…",
  pinFormatError: "कृपया सही 6 अंकों का PIN कोड दर्ज करें।",
  pinServiceable: "यह PIN सेवा योग्य है।",
  pinUnserviceable: "यह PIN अभी सेवा योग्य नहीं है। दोबारा जाँचें या ऑप्स से मदद लें।",
  pinCheckRequired: "सेव करने से पहले “PIN जाँचें” दबाएँ।",
  line1Required: "कृपया मकान नंबर या पता दर्ज करें।",
  cityRequired: "कृपया शहर का नाम दर्ज करें।",
  confirmAddressButton: "पते की पुष्टि करें",

  paymentLinkTitle: "प्रीपेड भुगतान लिंक (प्लेसहोल्डर)",
  paymentLinkBody: "इस लिंक से भुगतान करें। इस चैट में कार्ड या बैंक विवरण नहीं लिया जाता।",
  paymentLinkNote: "शेड्यूल किया गया — अभी डिलीवर नहीं हुआ है।",

  bannerPendingTitle: "कैरियर को अपडेट भेजा जा रहा है…",
  bannerPendingBody: "कैरियर सिस्टम की पुष्टि की प्रतीक्षा है। दोबारा सबमिट न करें।",
  bannerConfirmedReattemptTitle: "री-अटेम्प्ट शेड्यूल हो गया",
  bannerConfirmedAddressTitle: "अगले प्रयास के लिए पता अपडेट हो गया",
  bannerConfirmedPrepaidTitle: "प्रीपेड लिंक तैयार है",
  bannerConfirmedNotDeliveredNote: "शेड्यूल किया गया — अभी डिलीवर नहीं हुआ है।",
  bannerConfirmedRtoTitle: "रिटर्न टू ओरिजिन (RTO) कतार में है",
  bannerConfirmedRtoBody: "अब दोबारा डिलीवरी प्रयास नहीं होगा। ऑप्स टीम विक्रेता से सत्यापन करेगी।",
  bannerRetryTitle: "कैरियर से अभी पुष्टि नहीं हो सकी",
  bannerRetryBody: "आपका अपडेट सुरक्षित है और पुनः प्रयास ज़रूरी है। दोहरी बुकिंग नहीं होगी।",
  retryButton: "पुनः प्रयास करें",
  bannerHandoffTitle: "ऑप्स टीम को सौंपा गया",
  bannerHandoffBody: "ऑटोमेटेड सहायक रोका गया है और ऑप्स विशेषज्ञ आपका केस संभाल रहे हैं। आप यहाँ संदेश भेज सकते हैं — उत्तर लाइव दिखेगा।",
  bannerOptOutTitle: "अपडेट रोक दिए गए",
  bannerOptOutBody: "इस शिपमेंट के लिए आपको आगे कोई डिलीवरी संदेश नहीं मिलेगा।",
  bannerClosedTitle: "बातचीत बंद की गई",
  bannerClosedBody: "कोई RTO शुरू नहीं किया गया। मदद के लिए ऑप्स टीम से संपर्क करें।",
  errorLoadPrefix: "कुछ गड़बड़ हुई",
};

const TA: UiStrings = {
  opsView: "ஆப்ஸ் பார்வை",
  switchCase: "கேஸ்கள்",
  demoCasesTitle: "டெலிவரி கேஸை தேர்ந்தெடுக்கவும்",
  demoCasesEmpty: "NDR கேஸ்கள் இன்னும் இல்லை. ஆப்ஸ் கன்சோலில் இருந்து TMS-ஐ போல் செய்யவும்.",
  close: "மூடு",
  languageLabel: "மொழி",
  langAuto: "தானியங்கி",
  langDetectedHint: (l) => `கண்டறியப்பட்டது: ${l}`,
  attemptPrefix: "முயற்சி",
  codLabel: "COD",
  prepaidLabel: "ப்ரீபெய்ட்",
  failedContextPrefix: "டெலிவரி தோல்வி",

  statusLabels: {
    open: "நடவடிக்கை தேவை",
    contacted: "பதில் காத்திருப்பு",
    pending_confirmation: "உறுதிப்படுத்தவும்",
    pending_write: "கேரியர் நிலுவை",
    resolved_reattempt: "திட்டமிடப்பட்டது",
    resolved_address: "முகவரி புதுப்பிப்பு",
    resolved_prepaid: "ப்ரீபெய்ட் தயார்",
    resolved_rto: "RTO வரிசையில்",
    opted_out: "நிறுத்தப்பட்டது",
    escalated: "ஆப்ஸ் ஒப்படைப்பு",
    closed_polite: "மூடப்பட்டது",
  },
  reasonLabels: {
    CUSTOMER_NOT_REACHABLE: "டெலிவரி முயற்சி — யாரும் இல்லை",
    ADDRESS_ISSUE: "டெலிவரி முயற்சி — முகவரி சிக்கல்",
    FUTURE_DELIVERY_REQUESTED: "வாடிக்கையாளர் பிற தேதி கேட்டார்",
    CUSTOMER_REFUSED: "வாசலில் டெலிவரி மறுக்கப்பட்டது",
    COD_NOT_READY: "COD பணம் தயாராக இல்லை",
  },

  senderBot: "Dellivery உதவியாளர்",
  senderCustomer: "நீங்கள்",
  senderOps: "ஆப்ஸ் நிபுணர்",
  senderSystem: "புதுப்பிப்பு",
  composerPlaceholder: "பதில் எழுதவும் அல்லது நிறுத்த STOP அனுப்பவும்",
  composerDisabledOptOut: "STOP-க்குப் பிறகு அறிவிப்புகள் நிறுத்தப்பட்டன.",
  composerDisabledPaused: "ஆதரவு நிபுணருக்கு செய்தி எழுதுங்கள்…",
  sendLabel: "செய்தி அனுப்பு",
  loadingChat: "உரையாடல் ஏற்றப்படுகிறது…",
  noCaseSelectedTitle: "டெலிவரி கேஸை தேர்ந்தெடுக்கவும்",
  noCaseSelectedBody: "டெமோ NDR கேஸை திறக்கவும் அல்லது AWB எண்ணை உள்ளிடவும்.",
  pickDemoCase: "டெமோ கேஸ்கள்",
  enterAwbPlaceholder: "AWB உள்ளிடவும் (எ.கா. DLV-...)",
  openAwb: "திற",

  actionPickDate: "புதிய தேதி தேர்வு",
  actionFixAddress: "முகவரி திருத்தவும்",
  actionSwitchPrepaid: "ப்ரீபெய்டுக்கு மாற்றவும்",
  actionKeepCod: "COD வைத்து தேதி தேர்வு",
  actionNeedHelp: "ஆப்ஸ் உதவி கேட்கவும்",

  rescheduleTitle: "நாள் மற்றும் நேரத்தைத் தேர்ந்தெடுக்கவும்",
  rescheduleReviewTitle: "புதிய டெலிவரி நேரத்தை சரிபார்க்கவும்",
  rescheduleSubtitle: "கேரியருக்கு புதுப்பிக்கும் முன் கீழே உறுதிப்படுத்தவும்.",
  selectDateLabel: "டெலிவரி தேதி (IST)",
  selectSlotLabel: "நேர இடைவெளி",
  sundayNote: "ஞாயிறு தவிர",
  slots: {
    morning: { title: "காலை", window: "9 AM–1 PM" },
    afternoon: { title: "மதியம்", window: "1–5 PM" },
    evening: { title: "மாலை", window: "5–9 PM" },
  },
  reviewButton: "சரிபார்க்கவும்",
  confirmReattemptButton: "மீண்டும் முயற்சியை உறுதி செய்",
  editButton: "திருத்து",
  cancelButton: "ரத்து",
  summaryDate: "தேதி",
  summarySlot: "நேரம்",
  summaryAddress: "முகவரி",
  summaryAction: "நடவடிக்கை",
  noDatesAvailable: "டெலிவரி தேதிகள் இல்லை.",

  pendingActionTitle: "கேரியர் புதுப்பிப்புக்கு முன் உறுதிப்படுத்தவும்",
  pendingActionHint: "நீங்கள் உறுதிப்படுத்தும் வரை கேரியரில் சேமிக்கப்படாது.",
  confirmButton: "உறுதி செய்",
  confirmPrepaidButton: "ப்ரீபெய்ட் மாற்றத்தை உறுதி செய்",
  confirmRtoButton: "RTO-ஐ உறுதி செய்",
  actionTypeLabels: {
    reattempt: "மீண்டும் டெலிவரி முயற்சி",
    address: "முகவரி புதுப்பிப்பு",
    payment_mode: "COD → ப்ரீபெய்ட் மாற்றம்",
    rto: "அனுப்புநருக்கு திருப்பம் (RTO)",
    opt_out: "அறிவிப்புகள் நிறுத்தம்",
  },

  addressTitle: "டெலிவரி முகவரியைத் திருத்தவும்",
  addressSubtitle: "ரைடர் எளிதில் அடைய வீட்டு எண் அல்லது அடையாளத்தை உள்ளிடவும்.",
  fieldLine1: "முகவரி / வீட்டு எண்",
  fieldLandmark: "அடையாளம் (Landmark)",
  fieldCity: "நகரம்",
  fieldPincode: "6 இலக்க PIN",
  checkPinButton: "PIN சரிபார்",
  checkingPin: "சரிபார்க்கிறது…",
  pinFormatError: "சரியான 6 இலக்க PIN குறியீட்டை உள்ளிடவும்.",
  pinServiceable: "இந்த PIN சேவைக்குரியது.",
  pinUnserviceable: "இந்த PIN தற்போது சேவையில் இல்லை. சரிபார்க்கவும் அல்லது ஆப்ஸ் உதவியை நாடவும்.",
  pinCheckRequired: "சேமிக்கும் முன் “PIN சரிபார்” அழுத்தவும்.",
  line1Required: "வீட்டு எண் அல்லது தெரு முகவரியை உள்ளிடவும்.",
  cityRequired: "நகரத்தின் பெயரை உள்ளிடவும்.",
  confirmAddressButton: "முகவரியை உறுதி செய்",

  paymentLinkTitle: "ப்ரீபெய்ட் கட்டண இணைப்பு (placeholder)",
  paymentLinkBody: "இந்த இணைப்பின் மூலம் பணம் செலுத்தவும். கார்டு அல்லது வங்கி விவரங்கள் இங்கே பெறப்படமாட்டாது.",
  paymentLinkNote: "திட்டமிடப்பட்டது — இன்னும் டெலிவரி ஆகவில்லை.",

  bannerPendingTitle: "கேரியருக்கு புதுப்பிப்பு அனுப்பப்படுகிறது…",
  bannerPendingBody: "கேரியர் உறுதிப்படுத்தலுக்காக காத்திருக்கிறது. மீண்டும் சமர்ப்பிக்க வேண்டாம்.",
  bannerConfirmedReattemptTitle: "மீண்டும் முயற்சி திட்டமிடப்பட்டது",
  bannerConfirmedAddressTitle: "அடுத்த முயற்சிக்கு முகவரி புதுப்பிக்கப்பட்டது",
  bannerConfirmedPrepaidTitle: "ப்ரீபெய்ட் இணைப்பு தயார்",
  bannerConfirmedNotDeliveredNote: "திட்டமிடப்பட்டது — இன்னும் டெலிவரி ஆகவில்லை.",
  bannerConfirmedRtoTitle: "திருப்பி அனுப்ப (RTO) வரிசையில் சேர்க்கப்பட்டது",
  bannerConfirmedRtoBody: "மீண்டும் டெலிவரி முயற்சி செய்யப்படாது. ஆப்ஸ் குழு அனுப்புநருடன் சரிபார்க்கும்.",
  bannerRetryTitle: "கேரியரிடம் இன்னும் உறுதிப்படுத்த முடியவில்லை",
  bannerRetryBody: "உங்கள் புதுப்பிப்பு பாதுகாப்பாக சேமிக்கப்பட்டுள்ளது; மீண்டும் முயற்சி தேவை.",
  retryButton: "மீண்டும் முயற்சி",
  bannerHandoffTitle: "ஆப்ஸ் குழுவிடம் ஒப்படைக்கப்பட்டது",
  bannerHandoffBody: "தானியங்கி உதவியாளர் நிறுத்தப்பட்டுள்ளது; ஆப்ஸ் நிபுணர் உங்கள் கேஸை கவனிக்கிறார். நீங்கள் இங்கே தொடர்ந்து செய்தி அனுப்பலாம் — பதில் நேரலையில் தோன்றும்.",
  bannerOptOutTitle: "அறிவிப்புகள் நிறுத்தப்பட்டன",
  bannerOptOutBody: "இந்த பார்சலுக்கு இனி டெலிவரி செய்திகள் வராது.",
  bannerClosedTitle: "உரையாடல் மூடப்பட்டது",
  bannerClosedBody: "RTO தொடங்கப்படவில்லை. உதவி தேவைப்பட்டால் ஆப்ஸ் குழுவைத் தொடர்பு கொள்ளவும்.",
  errorLoadPrefix: "பிழை ஏற்பட்டது",
};

const DICT: Record<SupportedLanguage, UiStrings> = {
  en: EN,
  hinglish: HINGLISH,
  hi: HI,
  ta: TA,
};

export function getUiStrings(lang: SupportedLanguage): UiStrings {
  return DICT[lang] || EN;
}

export function getLocalizedReason(lang: SupportedLanguage, code: NdrReasonCode): string {
  const strings = getUiStrings(lang);
  return strings.reasonLabels[code] || code.replace(/_/g, " ");
}

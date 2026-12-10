/**
 * Small/large tier routing + the hard-coded escalation/pre-check triggers, all
 * checked in code before any model call — the FastLane lesson applied to
 * routing itself, not just to writes. See plan Section 4 "Router rules".
 *
 * Small tier is a whitelist of recognizably-easy turn shapes; anything not
 * recognized defaults to the large tier (safer than guessing "easy").
 */

// A leading "haan"/"yes" followed by substantial new content (e.g. "haan, Saffola Gold bhi de do")
// is NOT a pure confirmation — it's a new request riding along with a yes. Code blindly setting
// confirmed=true off a leading word alone (the old "starts with" check) would skip straight to
// create_order without the model ever processing the rest of that sentence — a real order-integrity
// bug, not just a routing nicety. isPureUtterance consumes the WHOLE message as a sequence of known
// phrases/filler words (longest-match first, so compounds like "confirm kar dijiye" still match) and
// only returns true if nothing unrecognized is left over.
// Covers all 10 Preferred_Language values in the data (Retailer_Master), not just Hindi/English —
// a retailer confirming in their own language deserves the same deterministic shortcut (CS17) as
// one confirming in Hindi/English. Romanized AND native-script forms are both listed since STT
// output script isn't guaranteed and the text-box fallback has only ever been tested Romanized.
const AFFIRMATIVE_PHRASES = [
  // English
  "yes", "yeah", "yep", "yup", "ok", "okay", "sure", "confirm", "place",
  // Hindi
  "haan", "haanji", "ha ji", "ji haan", "ha", "haa", "bilkul", "sahi hai", "ji", "theek hai", "kar do", "kar dijiye", "place kar do",
  // Native-script (Devanagari) forms of the same Hindi phrases above — added because Sarvam STT
  // returns Devanagari text for Hindi/Hinglish speech far more often than romanized text in
  // practice, and a spoken "haan"/"theek hai" that comes back in Devanagari has to match the exact
  // same way a romanized one would, not fall through to a model call for something this simple.
  "हाँ", "हां", "हांजी", "हा जी", "जी हाँ", "जी हां", "हा", "जी", "बिल्कुल", "सही है", "ठीक है", "ठीक",
  "अच्छा", "चलेगा", "कर दो", "कर दीजिए", "कर दीजिये", "प्लेस कर दो",
  // Gujarati
  "haa", "saru", "saaru", "હા", "સારું",
  // Marathi
  "ho", "theek ahe", "chalel", "हो", "ठीक आहे", "चालेल",
  // Tamil
  "aam", "aama", "seri", "ஆம்", "சரி",
  // Telugu
  "avunu", "sare", "అవును", "సరే",
  // Kannada
  "howdu", "sari", "ಹೌದು", "ಸರಿ",
  // Malayalam
  "athe", "sheri", "അതെ", "ശരി",
  // Bengali
  "hyan", "thik ache", "হ্যাঁ", "ঠিক আছে",
  // Odia
  "han", "ହଁ",
  // Assamese
  "hoi", "hôy", "হয়",
];
// "kar do"/"kar dijiye" ("please do it") are generic action-completers, not polarity-specific on
// their own — "cancel kar do" ("please cancel") is a pure negative despite containing them, so they're
// allowed to trail either list. isAffirmative is always checked first wherever both are consulted
// (turnLoop.js, router.js), so "kar do" alone still resolves as affirmative, not negative.
const NEGATIVE_PHRASES = [
  // English
  "no", "nope", "cancel",
  // Hindi
  "nahi", "nahin", "mat karo", "kar do", "kar dijiye",
  "नहीं", "रद्द करो", "मत करो", "कर दो", "कर दीजिए", "कर दीजिये",
  // Gujarati
  "na", "nathi", "ના", "નથી",
  // Marathi
  "nako", "नाही", "नको",
  // Tamil
  "illai", "ille", "இல்லை",
  // Telugu
  "kaadu", "ledu", "కాదు", "లేదు",
  // Kannada
  "illa", "ಇಲ್ಲ",
  // Malayalam
  "alla", "അല്ല", "ഇല്ല",
  // Bengali
  "না",
  // Odia
  "ନା",
  // Assamese
  "nohoy", "নহয়",
];
const FILLER_WORDS = new Set(["ji", "जी", "please", "sir"]);

function isPureUtterance(text, phrases) {
  let remaining = (text ?? "")
    .toLowerCase()
    .replace(/[.,!?]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!remaining) return false;
  const byLengthDesc = [...phrases].sort((a, b) => b.length - a.length);
  let matchedAny = false;

  while (remaining.length > 0) {
    const hit = byLengthDesc.find((p) => remaining === p || remaining.startsWith(`${p} `));
    if (hit) {
      matchedAny = true;
      remaining = remaining.slice(hit.length).trim();
      continue;
    }
    const firstWord = remaining.split(" ")[0];
    if (FILLER_WORDS.has(firstWord)) {
      remaining = remaining.slice(firstWord.length).trim();
      continue;
    }
    return false; // something left over that isn't a known phrase or filler — not a pure confirmation
  }
  return matchedAny;
}

const AFFIRMATIVE = { test: (text) => isPureUtterance(text, AFFIRMATIVE_PHRASES) };
const NEGATIVE = { test: (text) => isPureUtterance(text, NEGATIVE_PHRASES) };
const GREETING = /\b(hello|hi|namaste|namaskar|good morning|good afternoon|good evening)\b/i;
const CLOSING = /\b(thank you|thanks|dhanyavaad|dhanyawad|bye|goodbye|shukriya)\b/i;

const AMBIGUOUS_QUANTITY_KEYWORDS = [
  /\bdozen\b/i,
  /\bbox(es)?\b/i,
  /\bcarton(s)?\b/i,
  /thoda\s*zyada/i,
  /kuch\s*aur/i,
  /\bfew\b/i,
  /\bextra\b/i,
  /\bsome\s*more\b/i,
];
const COMPLAINT_KEYWORDS = [/\bgalat\b/i, /\bwrong\b/i, /shikayat/i, /complain/i, /pichli\s*baar/i, /last\s*time.*(wrong|mistake|galat)/i];
const HUMAN_KEYWORDS = [/\bmanager\b/i, /sales\s*rep/i, /insaan\s*se\s*baat/i, /\bhuman\b/i, /representative/i];
const DECLINE_KEYWORDS = [/not\s*interested/i, /nahi\s*chahiye/i, /no\s*order/i, /nahi\s*lena/i, /abhi\s*nahi/i];
const DISCOUNT_KEYWORDS = [/\bdiscount\b/i, /chhoot/i, /lower\s*price/i, /kam\s*rate/i, /rate\s*kam/i];
const DNC_KEYWORDS = [/don'?t\s*call/i, /do\s*not\s*call/i, /mat\s*karo\s*call/i, /phone\s*mat\s*karo/i, /dubara\s*call\s*mat/i];

function matchesAny(patterns, text) {
  return patterns.some((p) => p.test(text));
}

export const hasAmbiguousQuantityKeyword = (text) => matchesAny(AMBIGUOUS_QUANTITY_KEYWORDS, text);
export const hasComplaintKeyword = (text) => matchesAny(COMPLAINT_KEYWORDS, text);
export const hasHumanRequestKeyword = (text) => matchesAny(HUMAN_KEYWORDS, text);
export const hasDeclineSignal = (text) => matchesAny(DECLINE_KEYWORDS, text);
export const hasDiscountRequestKeyword = (text) => matchesAny(DISCOUNT_KEYWORDS, text);
export const hasDoNotCallKeyword = (text) => matchesAny(DNC_KEYWORDS, text);
export const isAffirmative = (text) => AFFIRMATIVE.test((text ?? "").trim());
export const isNegative = (text) => NEGATIVE.test((text ?? "").trim());

/**
 * @param {import("../types.js").OrderState} orderState
 * @param {string} utterance
 * @param {string|null} detectedLanguage - language code STT detected for this utterance, or null if unknown
 * @returns {"small"|"large"}
 */
export function classifyTurn(orderState, utterance, detectedLanguage = null) {
  const text = (utterance ?? "").trim();

  // --- hard escalation triggers, checked first (any one forces "large") ---
  if (detectedLanguage && orderState.language && detectedLanguage !== orderState.language) return "large"; // CS05
  if (hasComplaintKeyword(text)) return "large"; // CS06
  if (hasDiscountRequestKeyword(text)) return "large"; // CS08
  if (hasAmbiguousQuantityKeyword(text)) return "large"; // CS07/CS11
  if (hasDeclineSignal(text)) return "large"; // CS09/CS19
  if (hasHumanRequestKeyword(text)) return "large"; // CS10 (turnLoop short-circuits this before routing too)
  if (orderState.lines.length >= 2) return "large"; // multi-SKU in play
  if (orderState.crossSellOffered.length > 0 && !orderState.confirmationRequested) return "large"; // mid cross-sell decision
  // suggestionPending means the pending readback's confirmation question was bundled with a
  // recommendation nudge (CS14/Rule 18a) — a bare yes/no is genuinely ambiguous there (add it?
  // confirm as-is? both?), so this is exactly the judgment call the small-tier whitelist below
  // must never catch, even though the text itself looks like a plain affirmative/negative.
  if (orderState.suggestionPending) return "large";
  if (orderState.consecutiveToolErrors > 0) return "large";
  if (orderState.pendingClarification) return "large";

  // --- small-tier whitelist: everything else defaults to "large" ---
  if (orderState.confirmationRequested && (AFFIRMATIVE.test(text) || NEGATIVE.test(text))) return "small";
  if (GREETING.test(text)) return "small";
  if (CLOSING.test(text)) return "small";
  if (orderState.turnCount === 0) return "small"; // identity opener

  return "large";
}

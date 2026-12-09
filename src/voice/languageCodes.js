/**
 * Maps the data's Preferred_Language names (Retailer_Master) and the
 * orchestrator's short codes to Sarvam's BCP-47 language codes.
 *
 * Sarvam's Bulbul TTS voices don't cover every language Saaras STT
 * transcribes — notably Assamese (as-IN) is STT-only in the current API, so
 * an Assamese call can be transcribed but has no synthesized voice reply;
 * the caller must fall back to text-only for that one case.
 */
const TO_SARVAM = {
  Hindi: "hi-IN",
  hi: "hi-IN",
  English: "en-IN",
  en: "en-IN",
  Bengali: "bn-IN",
  Gujarati: "gu-IN",
  Kannada: "kn-IN",
  Malayalam: "ml-IN",
  Marathi: "mr-IN",
  Odia: "od-IN",
  Tamil: "ta-IN",
  Telugu: "te-IN",
  Assamese: "as-IN",
};

const TTS_UNSUPPORTED_SARVAM_CODES = new Set(["as-IN"]);

// Reverse of TO_SARVAM, landing on the same short/name form turnLoop.js stores in
// orderState.language (see its LANGUAGE_CODES map) — needed so a detected language
// coming back from STT can be compared apples-to-apples against orderState.language
// in router.classifyTurn's CS05 check, instead of comparing e.g. "hi-IN" to "hi" and
// wrongly flagging every single voice turn as a language switch.
const FROM_SARVAM = {
  "hi-IN": "hi",
  "en-IN": "en",
  "bn-IN": "Bengali",
  "gu-IN": "Gujarati",
  "kn-IN": "Kannada",
  "ml-IN": "Malayalam",
  "mr-IN": "Marathi",
  "od-IN": "Odia",
  "ta-IN": "Tamil",
  "te-IN": "Telugu",
  "as-IN": "Assamese",
};

export function toSarvamLanguageCode(languageNameOrCode) {
  return TO_SARVAM[languageNameOrCode] ?? "unknown";
}

/** Returns null (meaning "unknown/undetected", never treated as a mismatch) for an unrecognized code. */
export function fromSarvamLanguageCode(sarvamCode) {
  return FROM_SARVAM[sarvamCode] ?? null;
}

export function supportsTts(sarvamLanguageCode) {
  return !TTS_UNSUPPORTED_SARVAM_CODES.has(sarvamLanguageCode);
}

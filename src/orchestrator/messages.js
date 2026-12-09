/**
 * Hand-written text for the deterministic short-circuit replies (DNC, human-request,
 * repeated tool errors, both-providers-down, round-trip-budget-exceeded) — these never
 * go through the LLM, by design, so they can't be "translated on the fly"; the
 * both-providers-down case in particular must still produce a sentence when no LLM
 * call can be trusted to succeed at all. Hindi + English are hand-written (matches
 * generateReadback's language-coverage approach); any other Preferred_Language value
 * falls back to English rather than a wrong-language guess.
 */
const MESSAGES = {
  do_not_call: {
    en: "Understood, I won't call again about this. Thank you for your time.",
    hi: "ठीक है जी, मैं इस बारे में दोबारा कॉल नहीं करूँगा। आपके समय के लिए शुक्रिया।",
  },
  escalate_human_request: {
    en: "Of course — let me connect you with a colleague who can help you directly.",
    hi: "बिल्कुल जी, मैं आपको अपने किसी साथी से जोड़ देता हूँ जो आपकी सीधे मदद कर सकेंगे।",
  },
  escalate_tool_errors: {
    en: "Let me get a colleague to help you with this directly.",
    hi: "मैं अपने किसी साथी से आपकी मदद करवा देता हूँ, वो आपकी बात सीधे देख लेंगे।",
  },
  escalate_provider_failure: {
    en: "I'm having a little trouble connecting right now — let me get a colleague to call you back shortly.",
    hi: "अभी मुझे कनेक्ट करने में थोड़ी समस्या आ रही है — मैं अपने किसी साथी से आपको थोड़ी देर में कॉल बैक करवा देता हूँ।",
  },
  escalate_budget_exceeded: {
    en: "Let me connect you with a colleague who can help with this directly.",
    hi: "मैं आपको अपने किसी साथी से जोड़ देता हूँ जो इसमें सीधे आपकी मदद कर सकेंगे।",
  },
};

export function localize(key, language) {
  const entry = MESSAGES[key];
  return entry[language] ?? entry.en;
}

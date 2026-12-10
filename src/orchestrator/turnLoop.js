/**
 * The per-utterance entry point: deterministic pre-checks (never model-judged) run
 * first, then routed model turns. See plan Section 4 "Turn loop".
 */
import { getSession, createSession, setSession, endSession } from "./state.js";
import {
  classifyTurn,
  hasComplaintKeyword,
  hasHumanRequestKeyword,
  hasDoNotCallKeyword,
  isAffirmative,
  isNegative,
} from "./router.js";
import { buildSystemPrompt } from "./prompts.js";
import { runTurn } from "./llmClient.js";
import { lookupRetailer, escalateToHuman, logComplaint, setDoNotCall, createOrder, orderSuccessText } from "../gateway/tools.js";
import { localize } from "./messages.js";
import { sanitizeReply } from "./sanitizeReply.js";
import { getDb } from "../db.js";

// Turns, not messages: each entry in state.history is a WHOLE turn's worth of raw messages (user
// text, any tool_calls/tool-result exchange, final assistant text), so trimming drops whole turns
// and never leaves a dangling tool_calls/tool-result pair.
//
// TEMPORARY: user explicitly asked to pass the full conversation history, uncapped, for now. Groq
// (the original reason for capping this at 4) is gone from the codebase entirely — Gemini is the
// sole LLM provider (see llmClient.js) — but leaving this uncapped is still a latent risk on a long
// call: history keeps growing every turn, and Gemini has its own per-request input-size limits.
// Infinity means .slice(-Infinity) is a no-op. Revisit with a real cap if a long call's history
// ever actually hits that ceiling.
const MAX_HISTORY_TURNS = Infinity;

/** Preferred_Language values the data actually uses that we have hand-written readback templates for; others pass through by name per the plan's language-coverage note. */
const LANGUAGE_CODES = { Hindi: "hi", English: "en" };

function languageCodeFor(preferredLanguageName) {
  return LANGUAGE_CODES[preferredLanguageName] ?? preferredLanguageName ?? "hi";
}

// callId -> retailer profile, fetched once per call rather than refetched every turn.
const retailerProfileCache = new Map();

function getRetailerProfile(callId, retailerId) {
  if (!retailerProfileCache.has(callId)) {
    retailerProfileCache.set(callId, lookupRetailer(retailerId));
  }
  return retailerProfileCache.get(callId);
}

export function startCall(callId, retailerId) {
  const profile = getRetailerProfile(callId, retailerId);
  const state = createSession(callId, retailerId);
  state.distributorId = profile.distributorId;
  state.language = languageCodeFor(profile.preferredLanguage);
  setSession(callId, state);

  getDb()
    .prepare(`INSERT INTO calls (call_id, retailer_id, started_at, language_used, status) VALUES (?, ?, ?, ?, ?)`)
    .run(callId, retailerId, new Date().toISOString(), state.language, "in_progress");

  return { orderState: state, retailerProfile: profile };
}

export function endCall(callId, status = "completed") {
  const state = getSession(callId);
  getDb()
    .prepare(`UPDATE calls SET ended_at = ?, status = ?, transcript_json = ? WHERE call_id = ?`)
    .run(new Date().toISOString(), status, JSON.stringify(state?.history ?? []), callId);
  retailerProfileCache.delete(callId);
  endSession(callId);
}

/** newMessages is runTurn's raw tool_calls/tool-result exchange for this turn (empty for a deterministic short-circuit, which never calls the model). */
function pushHistory(state, userText, newMessages, assistantText) {
  const turn = [{ role: "user", content: userText }, ...newMessages, { role: "assistant", content: assistantText }];
  state.history = [...state.history, turn].slice(-MAX_HISTORY_TURNS);
}

/**
 * @param {string} callId
 * @param {string} utterance - retailer's turn (from STT or the text fallback)
 * @param {string|null} [detectedLanguage] - language code STT detected for this utterance, or null if unknown
 * @returns {Promise<{orderState: object, replyText: string, tier?: "small"|"large", toolLog?: Array, shortCircuit?: string, forcedEscalation?: boolean}>}
 */
export async function handleTurn(callId, utterance, detectedLanguage = null) {
  let state = getSession(callId);
  if (!state) throw new Error(`No active session for callId ${callId}; call startCall first`);

  const profile = getRetailerProfile(callId, state.retailerId);
  const text = (utterance ?? "").trim();
  const turnIndex = state.turnCount; // 0 for the retailer's very first utterance this call

  let replyText;
  let meta;

  if (hasDoNotCallKeyword(text)) {
    setDoNotCall(state.retailerId);
    replyText = localize("do_not_call", state.language);
    meta = { shortCircuit: "do_not_call" };
  } else if (hasHumanRequestKeyword(text)) {
    escalateToHuman(state.retailerId, callId, "human_request", text);
    replyText = localize("escalate_human_request", state.language);
    meta = { shortCircuit: "escalate_to_human" };
  } else if (state.consecutiveToolErrors >= 2) {
    state.consecutiveToolErrors = 0;
    escalateToHuman(state.retailerId, callId, "repeated_tool_errors", text);
    replyText = localize("escalate_tool_errors", state.language);
    meta = { shortCircuit: "escalate_to_human" };
  } else {
    // Defense in depth: logged regardless of whether the model also calls log_complaint itself (CS06).
    // No model turn has happened yet this turn, so there's no model-written summary to use here —
    // the raw triggering utterance is passed as the summary, with state attached so logComplaint can
    // still ground it in the recent conversation for whoever follows up.
    if (hasComplaintKeyword(text)) logComplaint(state.retailerId, callId, text, state);

    // CS15 identity gate: the retailer's affirmative answer to the opening identity check unlocks
    // purchase-history/recommendation tools for the rest of the call. Deliberately not scoped to
    // turnIndex === 1: a retailer's first reply is very often a question ("what do you have?")
    // rather than a plain yes, and Rule 1 has the model re-ask the identity question on exactly that
    // case — this check has to still be live on turn 2, 3, ... whenever that plain "yes" actually
    // lands, or identityVerified could never become true for the rest of the call (confirmed live:
    // every such call then hit repeated_tool_errors and force-escalated, since the model kept being
    // blocked by this same guard with no way to ever clear it).
    if (!state.identityVerified && isAffirmative(text)) {
      state.identityVerified = true;
    }

    // The confirmation gate (CS17 / canCreateOrder) is deterministic, not a model judgment call:
    // whether the retailer actually said yes/no to the specific readback just issued is decided
    // here in code, exactly like the identity gate above — the model only acts on the resulting flag.
    if (state.confirmationRequested && !state.confirmed) {
      if (isAffirmative(text)) {
        state.confirmed = true;
        // isAffirmative only matches a PURE yes/no utterance (isPureUtterance) — nothing else mixed
        // in. That rules out the one case that would make this genuinely ambiguous even when
        // suggestionPending is true (the readback's confirmation question bundled in a recommendation
        // nudge, Rule 18): a retailer who actually means "yes, add the suggested item" would have to
        // NAME it ("haan Saffola Gold bhi daal do") to say so, which isn't a pure utterance and never
        // reaches this branch at all (it falls through to the model below, Rule 18a). So a bare
        // "yes"/"haan"/"ha ji" here — with nothing else said — unambiguously answers the one
        // question actually asked last: shall I place this order. Treating it as anything other than
        // immediate confirmation was the live bug this comment replaces: suggestionPending used to
        // skip straight to the model instead, which then just re-read the same readback turn after
        // turn on every later plain "yes" instead of ever calling create_order.
        //
        // What happens next is ALSO deterministic — Rule 20 leaves the model no judgment call ("call
        // create_order NOW... don't wait for anything else first"), so place the order directly here
        // and skip the model round-trip for this turn entirely. This is the actual fix for the
        // failure mode the last two bugs were patching around the edges of: the model not reliably
        // calling create_order right away, or looping on generate_readback afterward instead of
        // reporting the success (tools.js/llmClient.js). Removing the model from this one step
        // removes that whole failure class instead of chasing more symptoms of it.
        let orderResult;
        try {
          orderResult = createOrder(state);
        } catch {
          orderResult = null; // stock drift or similar since the readback — fall through to the
          // model path below so this gets explained with judgment (Rule 15/26/29), not a bare
          // deterministic failure message; confirmed stays true, the retailer did say yes.
        }
        if (orderResult) {
          state.orderPlaced = true;
          replyText = orderSuccessText(orderResult, state.language) ?? localize("escalate_tool_errors", state.language);
          meta = { tier: null, toolLog: [{ name: "create_order", arguments: {}, result: orderResult }], forcedEscalation: false, shortCircuit: "create_order" };
          pushHistory(state, text, [], replyText);
          state.turnCount = turnIndex + 1;
          setSession(callId, state);
          return { orderState: state, replyText, ...meta };
        }
      } else if (isNegative(text)) {
        state.confirmationRequested = false;
        state.readbackHash = null;
      }
    }

    const tier = classifyTurn(state, text, detectedLanguage);
    const systemPrompt = buildSystemPrompt({ orderState: state, retailerProfile: profile, tier });
    const messages = [{ role: "system", content: systemPrompt }, ...state.history.flat(), { role: "user", content: text }];

    const turnResult = await runTurn(tier, state, messages);
    state = turnResult.orderState;
    state.lastModelTier = tier;
    // CS05: the switch itself already forced "large" tier above (classifyTurn); persist it now so the
    // system prompt's language instruction and the TTS voice selection both follow the retailer, instead
    // of silently reverting to the original preferred language on every later turn.
    if (detectedLanguage && detectedLanguage !== state.language) state.language = detectedLanguage;
    // Sanitized before it's stored in history too, so later turns' context matches exactly what the
    // retailer actually heard — never a markdown-laden version they never saw.
    replyText = sanitizeReply(turnResult.replyText);
    meta = { tier, toolLog: turnResult.toolLog, forcedEscalation: !!turnResult.forcedEscalation };
    pushHistory(state, text, turnResult.newMessages ?? [], replyText);
    state.turnCount = turnIndex + 1;
    setSession(callId, state);
    return { orderState: state, replyText, ...meta };
  }

  pushHistory(state, text, [], replyText);
  state.turnCount = turnIndex + 1;
  setSession(callId, state);

  return { orderState: state, replyText, ...meta };
}

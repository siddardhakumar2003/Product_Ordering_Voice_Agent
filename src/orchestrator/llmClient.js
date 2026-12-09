/**
 * Groq (primary) / Gemini (fallback on rate-limit or failure) behind one call
 * shape, because both expose an OpenAI-compatible chat-completions endpoint —
 * one function serves both providers, no SDK mismatch to bridge.
 */
import { config } from "../config.js";
import { getToolSchemasForLlm, runTool } from "../gateway/schema.js";
import { escalateToHuman, orderSuccessText } from "../gateway/tools.js";
import { localize } from "./messages.js";

const PROVIDERS = {
  groq: { baseUrl: "https://api.groq.com/openai/v1", apiKey: config.groq.apiKey },
  gemini: { baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", apiKey: config.gemini.apiKey },
};

/** A find_products result that's already flagged AMBIGUOUS_BUT_ALREADY_RESOLVED (schema.js) counts
 * as resolved — the model's been told exactly which SKU to use, so it's not a genuine unresolved
 * attempt even though the raw array still has >1 entries. */
function findProductsMatchCount(result) {
  if (typeof result?.note === "string" && result.note.startsWith("AMBIGUOUS_BUT_ALREADY_RESOLVED")) return 1;
  const matches = Array.isArray(result) ? result : Array.isArray(result?.result) ? result.result : Array.isArray(result?.matches) ? result.matches : null;
  return matches ? matches.length : null; // null = not a recognizable find_products result shape at all
}

function clarificationForMatches(matches, language) {
  if (matches?.length > 1) {
    const names = matches.map((p) => `${p.productName} (${p.packSize})`).join(language === "hi" ? " ya " : " or ");
    return language === "hi"
      ? `Ek chhoti si clarification chahiye — ${names} mein se kaunsa pack chahiye?`
      : `Just need one quick clarification — which pack would you like: ${names}?`;
  }
  if (matches?.length === 0) {
    return language === "hi"
      ? "Maaf kijiye, yeh product humare catalog mein nahi mil raha — kya aap product ka naam thoda alag tarike se bata sakte hain?"
      : "Sorry, I can't find that product in our catalog — could you tell me the product name a different way?";
  }
  return null;
}

function firstUnresolvedItem(items) {
  return items?.find((it) => !it.resolved) ?? null;
}

/** Same branching the model is TOLD to do in prompts.js's resolve_order_items rule — a naming
 * problem (not_found/ambiguous) needs the retailer to restate the product; a quantity/business-rule
 * problem (below_moq/exceeds_stock/unit_mismatch/invalid_quantity) needs them to adjust the number,
 * and the item already carries every fact needed to say exactly why (availableStockUnits/moqUnits).
 * This is the harness's own backstop for that same decision — if the model doesn't follow the prompt
 * rule and loops instead, the retailer still gets the specific, correct question either way. */
function clarificationForUnresolvedItem(item, language) {
  if (!item) return null;
  if (item.reason === "not_found" || item.reason === "ambiguous") {
    return clarificationForMatches(item.candidates ?? [], language);
  }
  const name = item.productName ? `${item.productName} (${item.packSize})` : language === "hi" ? "yeh item" : "that item";
  if (item.reason === "exceeds_stock") {
    return language === "hi"
      ? `${name} ka abhi sirf ${item.availableStockUnits} available hai — kitna bhej doon?`
      : `Only ${item.availableStockUnits} of ${name} is available right now — how many would you like instead?`;
  }
  if (item.reason === "below_moq") {
    return language === "hi"
      ? `${name} ka minimum order ${item.moqUnits} hai — kam se kam utna chahiye?`
      : `The minimum order for ${name} is ${item.moqUnits} — would you like at least that much?`;
  }
  // unit_mismatch / invalid_quantity: whatever quantity got through wasn't a plain usable number.
  return language === "hi"
    ? `${name} ke liye kitni quantity chahiye, ek sahi number mein bata dein?`
    : `Could you give me a plain number for how many of ${name} you'd like?`;
}


/** Turns the specific call that crossed a resolution-attempt limit into something real to say, so
 * the forced-early-exit path still ends the turn with a reply instead of a bare escalation or an
 * unbounded retry loop. Returns {text, isClarification, clarificationKind} — isClarification tells
 * the caller whether to set pendingClarification (a genuine question for the retailer) or not (a
 * nudge to the model itself, e.g. when it's stuck re-verifying something that's already fine —
 * nothing for the retailer to clarify there); clarificationKind is the specific OrderState enum
 * value ("sku" for a naming/ambiguity question, "quantity" for a stock/MOQ/unit number question).
 * Distinguishes "genuinely ambiguous" (>1 match — ask which one) from "not found at all" (0 matches
 * — ask the retailer to restate it) from "stuck on an already-resolved/valid item" (the model's own
 * confusion, not the retailer's). */
function buildForcedClarification(call, language) {
  if (call?.name === "find_products") {
    const matches = Array.isArray(call.result) ? call.result : Array.isArray(call.result?.result) ? call.result.result : Array.isArray(call.result?.matches) ? call.result.matches : null;
    const message = clarificationForMatches(matches, language);
    if (message) return { text: message, isClarification: true, clarificationKind: "sku" };
  }
  if (call?.name === "resolve_order_items") {
    const badItem = firstUnresolvedItem(call.result?.items);
    const message = clarificationForUnresolvedItem(badItem, language);
    if (message) {
      const isQuantityIssue = badItem.reason === "below_moq" || badItem.reason === "exceeds_stock" || badItem.reason === "unit_mismatch" || badItem.reason === "invalid_quantity";
      return { text: message, isClarification: true, clarificationKind: isQuantityIssue ? "quantity" : "sku" };
    }
    // Stuck repeating a call whose items are all actually fine (resolved, or a quantity/stock
    // problem the model already has full detail on) — there's nothing for the retailer to clarify;
    // just nudge the model to stop re-verifying and move on to summarizing/confirming.
    return {
      text:
        language === "hi"
          ? "Yeh order mein already add ho gaya hai — kya aap order ka summary sun kar confirm karna chahenge, ya aur kuch add karna hai?"
          : "That's already been added to the order — would you like to hear the order summary to confirm, or add anything else?",
      isClarification: false,
    };
  }
  return {
    text:
      language === "hi"
        ? "Maaf kijiye, ek baar fir se bata dein — aapko kaun kaun se items aur kitni quantity mein chahiye?"
        : "Sorry, could you tell me the full list of items and quantities you'd like, one more time?",
    isClarification: true,
    clarificationKind: "sku",
  };
}

function safeJsonParse(str) {
  try {
    return JSON.parse(str || "{}");
  } catch {
    return {};
  }
}

/**
 * Gemini's OpenAI-compat endpoint rejects any assistant tool_calls message that lacks its own
 * `thought_signature` (attached under extra_content.google on messages Gemini itself produced).
 * A tool_calls message from Groq (or from a prior Gemini call stripped by this same function)
 * never carries one, so continuing that conversation on Gemini fails outright. Collapsing any
 * such message plus its paired tool-result messages into one plain-text summary sidesteps the
 * requirement entirely — the model loses a little "thinking" continuity, never correctness.
 */
function sanitizeForGemini(messages) {
  const out = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (msg.role === "assistant" && msg.tool_calls?.length) {
      const callIds = new Set(msg.tool_calls.map((tc) => tc.id));
      const toolResults = [];
      let j = i + 1;
      while (j < messages.length && messages[j].role === "tool" && callIds.has(messages[j].tool_call_id)) {
        toolResults.push(messages[j]);
        j++;
      }
      const summary = msg.tool_calls
        .map((tc) => {
          const res = toolResults.find((r) => r.tool_call_id === tc.id);
          return `Called ${tc.function.name}(${tc.function.arguments}) -> ${res?.content ?? ""}`;
        })
        .join("\n");
      // Not "assistant": Gemini also refuses a request ending on a model turn. "system" sidesteps
      // both that rule and the thought_signature requirement (there's no functionCall part left).
      out.push({ role: "system", content: summary });
      i = j - 1;
    } else {
      out.push(msg);
    }
  }
  return out;
}

async function chatCompletion(provider, model, messages, tools) {
  const { baseUrl, apiKey } = PROVIDERS[provider];
  const safeMessages = provider === "gemini" ? sanitizeForGemini(messages) : messages;
  const resp = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ model, messages: safeMessages, tools, tool_choice: tools?.length ? "auto" : undefined }),
  });

  if (!resp.ok) {
    const bodyText = await resp.text().catch(() => "");
    const err = new Error(`${provider} chat completion failed (${resp.status}): ${bodyText}`);
    err.status = resp.status;
    err.provider = provider;
    throw err;
  }

  const data = await resp.json();
  const choice = data.choices[0];
  // Gemini attaches extra_content.google.thought_signature to its own assistant messages; Groq's
  // strict schema validator 400s outright on any message carrying an unrecognized top-level key like
  // that one. sanitizeForGemini already collapses any tool_calls message unconditionally before a
  // later Gemini call, so this is never actually read back by either provider — stripping it here,
  // once, at the source, means a Gemini-produced message can safely sit in history (even across
  // turns, since that history now persists) without permanently 400ing every later Groq attempt.
  // eslint-disable-next-line no-unused-vars
  const { extra_content, ...cleanMessage } = choice.message;
  return {
    content: choice.message.content ?? "",
    toolCalls: (choice.message.tool_calls ?? []).map((tc) => ({
      id: tc.id,
      name: tc.function.name,
      arguments: safeJsonParse(tc.function.arguments),
    })),
    rawAssistantMessage: cleanMessage,
  };
}

const RETRIABLE_STATUSES = new Set([429, 503]);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** One retry after a short backoff for a rate-limit/overload status, since those are typically transient (seconds, not minutes). */
async function chatCompletionWithRetry(provider, model, messages, tools) {
  try {
    return await chatCompletion(provider, model, messages, tools);
  } catch (err) {
    if (!RETRIABLE_STATUSES.has(err.status)) throw err;
    await sleep(1500);
    return await chatCompletion(provider, model, messages, tools);
  }
}

// Groq (the large tier's 120B model) is the intended long-term primary — Gemini is normally just
// the fallback for outages/quota exhaustion. TEMPORARY: user explicitly asked to run on Gemini only
// for now (Groq's daily quota was repeatedly re-exhausted by this session's own testing) — revert
// GEMINI_ONLY to false, and PREFER_GEMINI_FIRST stays the normal fallback-order knob, once told to
// switch back to Groq.
const GEMINI_ONLY = true;
const PREFER_GEMINI_FIRST = false;

/** Tries the preferred provider first (with one retry); falls back to the other (also with one retry) if its key is configured. */
async function callWithFallback(smallOrLargeModel, messages, tools) {
  if (GEMINI_ONLY) return await chatCompletionWithRetry("gemini", config.gemini.model, messages, tools);

  const primary = PREFER_GEMINI_FIRST ? "gemini" : "groq";
  const secondary = PREFER_GEMINI_FIRST ? "groq" : "gemini";
  const modelFor = (provider) => (provider === "gemini" ? config.gemini.model : smallOrLargeModel);

  try {
    return await chatCompletionWithRetry(primary, modelFor(primary), messages, tools);
  } catch (err) {
    console.error(`[llmClient] ${primary} call failed, falling back to ${secondary}:`, err.message);
    if (!config[secondary].apiKey) throw err;
    return await chatCompletionWithRetry(secondary, modelFor(secondary), messages, tools);
  }
}

// Groq's large-tier model (openai/gpt-oss-120b) is observed to re-verify already-known facts
// (e.g. calling find_products for the same query several times in one turn) even with an explicit
// prompt rule against it — 8 wasn't enough headroom for a routine quantity-change turn. Widened so
// that quirk degrades turn latency, not correctness (forced escalation on a turn that should succeed).
const MAX_TOOL_ROUNDTRIPS = 14;

/**
 * Runs one tier's tool-use loop to completion: model -> (tool calls -> gateway -> model)* -> final text.
 * Every tool call is re-validated by gateway/tools.js regardless of which tier or provider chose it.
 *
 * @param {"small"|"large"} tier
 * @param {object} orderState
 * @param {Array<{role: string, content: string}>} conversationMessages - system + prior turns + this turn's user message
 * @returns {Promise<{orderState: object, replyText: string, toolLog: Array, tier: "small"|"large", forcedEscalation: boolean, newMessages: Array}>}
 *   newMessages is every raw provider message (assistant tool_calls + tool results) generated this
 *   turn, beyond what was passed in — the caller persists these into history so a SKU/fact resolved
 *   via a tool call survives into later turns, not just the final text reply.
 */
export async function runTurn(tier, orderState, conversationMessages) {
  const model = tier === "small" ? config.groq.smallModel : config.groq.largeModel;
  const tools = getToolSchemasForLlm();
  const messages = [...conversationMessages];
  const startLength = messages.length; // everything appended past this point is new this turn
  const toolLog = [];
  let state = orderState;
  // Groq's large-tier model (openai/gpt-oss-120b) was observed re-calling the same tool with the
  // same arguments many times in one turn despite an explicit prompt rule against it — enough to
  // exhaust the round budget on an otherwise-simple turn. A prompt rule alone wasn't reliable
  // enough; this tracks exact repeats and feeds the cached result back with a blunt corrective
  // note instead of hitting the gateway again, since models follow an inline tool-result far more
  // reliably than a rule buried in the system prompt.
  const seenCalls = new Map(); // `${name}:${JSON.stringify(args)}` -> resultPayload
  // Only safe to dedupe when identical args always mean an identical intended result/effect within
  // one turn. Most stateful tools (upsert_order_line, generate_readback, create_order,
  // offer_recommendations, request_callback, escalate_to_human, log_complaint) must never be
  // short-circuited by argument shape alone — e.g. create_order's args are always `{}`, so caching
  // it would mask a real confirmation-state change between two calls in the same turn.
  // resolve_order_items is the one exception: its args ARE the full intended effect (which items,
  // which quantities), and upsertOrderLine's own unchanged-line no-op already makes repeating it
  // idempotent — so it's as safe to dedupe as a read-only lookup, and doing so is what lets the
  // model be told "stop calling it again" instead of silently re-running it 14 times after the
  // first call already succeeded (observed live: resolved on round 1, called again unchanged
  // every round after until the budget ran out and forced a human handoff for no reason).
  // get_recommendation_candidates is read-only (unlike the old get_recommendations, which mutated
  // crossSellOffered as a side effect) — that mutation now lives only in offer_recommendations.
  const DEDUPABLE_TOOLS = new Set(["find_products", "check_stock", "get_purchase_history", "validate_quantity", "get_recommendation_candidates", "resolve_order_items"]);
  // The "stop calling it again" note above is routinely ignored — a real escalation
  // (call-797a4da3) showed the model cycling through the SAME few already-ambiguous find_products/
  // check_stock calls across many rounds (never asking the retailer which pack size), until the
  // round budget ran out and it forced a human handoff instead of ever producing a reply. Don't trust
  // the model to self-correct after being told to stop more than a couple of times — bail out of the
  // tool loop early and manufacture a real clarifying question instead of burning the rest of the
  // budget toward the same dead end.
  //
  // This must key on ONE call repeating, not an accumulation across different calls: a legitimate
  // multi-item turn (3 items to resolve) routinely racks up several different one-off duplicate
  // notes just from the model double-checking things it already looked up — that's normal churn,
  // not a stuck loop, and cutting the turn short on that basis produced a stale, wrong clarification
  // (asking about an item from two calls ago while the retailer had just answered about a different
  // one). Only the SAME exact call repeating past the limit is a real "going in circles" signal.
  const DUPLICATE_REPEAT_LIMIT = 2; // same exact call served from cache this many times (3 calls total) => genuinely stuck
  const duplicateRepeatCounts = new Map(); // callKey -> times re-served from cache
  let stuckCall = null; // {name, result} for the specific call that crossed the limit, if any

  // Separate from the exact-repeat check above: this counts DIFFERENT find_products attempts (e.g.
  // "parachute oil", then "parachute coconut oil", then "parachute 200ml") that each still failed to
  // land on exactly one match — the model trying several honest reformulations and still not
  // resolving the product, as distinct from asking the identical question over and over. Product-
  // name resolution is the harness's job to bound, not something to leave to the model's own sense
  // of when it's tried enough: after this many distinct failed attempts in one turn, stop retrying
  // and ask the retailer directly rather than let the model keep guessing at phrasing indefinitely.
  const UNRESOLVED_FIND_PRODUCTS_LIMIT = 3;
  let unresolvedFindProductsAttempts = 0;
  let lastUnresolvedFindProductsCall = null;

  // Same idea, for resolve_order_items specifically: ANY unresolved item (not_found/ambiguous — a
  // naming problem worth a bounded number of reformulation attempts — or below_moq/exceeds_stock/
  // unit_mismatch/invalid_quantity — a quantity/business-rule problem the model already has
  // everything it needs to report immediately) gets a bounded number of attempts before the harness
  // forces a reply itself. This is the backstop for the prompt rule telling the model to report
  // quantity problems right away rather than looping — if it doesn't follow that rule, the retailer
  // still gets the correct, specific question (clarificationForUnresolvedItem picks the right one
  // off the item's own reason) instead of the call stalling indefinitely.
  const UNRESOLVED_RESOLVE_ITEMS_LIMIT = 3;
  let unresolvedResolveItemsAttempts = 0;
  let lastUnresolvedResolveItemsCall = null;

  // generate_readback isn't in DEDUPABLE_TOOLS above — its args are always `{}`, but its result
  // depends on the CURRENT cart, which can legitimately change between two calls in the same turn
  // (e.g. resolve another item, then re-readback), so blindly caching by args would risk serving a
  // stale readback. It's always re-run fresh instead; this just watches whether CONSECUTIVE calls
  // keep producing the exact same text — that's a real "stuck, not making progress" signal, not a
  // false positive, since a genuinely new readback after a cart change would produce different text
  // and reset the counter. Observed live (call-0653e95b): the model got back the correct readback
  // text on round 1 and then called generate_readback 13 more times with the identical result,
  // never once replying with it, until the budget ran out and forced a pointless human handoff.
  const GENERATE_READBACK_REPEAT_LIMIT = 2; // same text produced this many extra times (3 calls total) => stuck
  let generateReadbackRepeatCount = 0;
  let lastGenerateReadbackText = null;

  // Set once create_order succeeds this turn; used by every forced-exit path below so a real
  // success is always reported (per Rule 24) instead of escalating or echoing stale readback text
  // just because the model kept calling tools after the order was already placed.
  let lastCreateOrderResult = null;

  try {
    for (let round = 0; round < MAX_TOOL_ROUNDTRIPS; round++) {
      const response = await callWithFallback(model, messages, tools);

      if (response.toolCalls.length === 0) {
        return {
          orderState: state,
          replyText: response.content,
          toolLog,
          tier,
          forcedEscalation: false,
          newMessages: messages.slice(startLength),
        };
      }

      messages.push(response.rawAssistantMessage);

      for (const call of response.toolCalls) {
        const callKey = `${call.name}:${JSON.stringify(call.arguments)}`;
        let resultPayload;
        if (DEDUPABLE_TOOLS.has(call.name) && seenCalls.has(callKey)) {
          // Wrapped, never spread: the cached payload can be an array (find_products) or an
          // object — `{...arrayResult}` would silently turn an array into a numeric-keyed object.
          resultPayload = {
            result: seenCalls.get(callKey),
            note: "DUPLICATE_CALL: you already called this exact tool with these exact arguments earlier in this turn — 'result' is the same data as before. Stop calling it again and proceed to your next step now.",
          };
          const repeatCount = (duplicateRepeatCounts.get(callKey) ?? 0) + 1;
          duplicateRepeatCounts.set(callKey, repeatCount);
          if (repeatCount >= DUPLICATE_REPEAT_LIMIT) stuckCall = { name: call.name, result: seenCalls.get(callKey) };
        } else {
          try {
            const { orderState: nextState, result } = runTool(call.name, state, call.arguments);
            state = nextState ?? state;
            resultPayload = result;
            state.consecutiveToolErrors = result?.ok === false ? state.consecutiveToolErrors + 1 : 0;
          } catch (err) {
            state.consecutiveToolErrors += 1;
            resultPayload = { ok: false, error: err.message, code: err.code ?? "error" };
          }
          seenCalls.set(callKey, resultPayload);

          if (call.name === "find_products") {
            const matchCount = findProductsMatchCount(resultPayload);
            if (matchCount !== null && matchCount !== 1) {
              unresolvedFindProductsAttempts += 1;
              lastUnresolvedFindProductsCall = { name: call.name, result: resultPayload };
            }
          }

          if (call.name === "resolve_order_items" && firstUnresolvedItem(resultPayload?.items)) {
            unresolvedResolveItemsAttempts += 1;
            lastUnresolvedResolveItemsCall = { name: call.name, result: resultPayload };
          }

          if (call.name === "generate_readback" && typeof resultPayload?.text === "string") {
            if (resultPayload.text === lastGenerateReadbackText) {
              generateReadbackRepeatCount += 1;
            } else {
              generateReadbackRepeatCount = 0;
              lastGenerateReadbackText = resultPayload.text;
            }
          }

          if (call.name === "create_order" && resultPayload?.orderId) {
            lastCreateOrderResult = resultPayload;
          }
        }
        toolLog.push({ name: call.name, arguments: call.arguments, result: resultPayload });
        messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(resultPayload) });
      }

      // If create_order already succeeded this turn and the model is now stuck looping on
      // generate_readback instead of reporting that (observed live: order genuinely placed, model
      // kept re-reading back the now-irrelevant pre-order summary), report the real success
      // (Rule 24's shape) rather than either echoing stale readback text or falling through to a
      // round-budget escalation over an order that already went through fine.
      if (generateReadbackRepeatCount >= GENERATE_READBACK_REPEAT_LIMIT && state.orderPlaced && lastCreateOrderResult) {
        const text = orderSuccessText(lastCreateOrderResult, state.language);
        if (text) {
          return { orderState: state, replyText: text, toolLog, tier, forcedEscalation: false, newMessages: messages.slice(startLength) };
        }
      }

      // Checked ahead of the generic forcingCall dispatch below: a stuck generate_readback already
      // carries its own exact, correct reply (the readback text itself) — no need to route it
      // through buildForcedClarification's guesswork when the right answer is sitting right there.
      // Guarded on !state.orderPlaced: once create_order has actually succeeded this call (even
      // earlier in this same tool-call loop), the readback text is stale pre-order copy — forcing it
      // as the reply would tell the retailer "should I place the order?" about an order that's
      // already placed. generateReadback itself no longer corrupts confirmed/orderPlaced once
      // orderPlaced is true, but this harness-level exit still shouldn't echo its stale text as if
      // nothing had happened; falling through lets the model's own (post-create_order) reply stand.
      if (generateReadbackRepeatCount >= GENERATE_READBACK_REPEAT_LIMIT && lastGenerateReadbackText && !state.orderPlaced) {
        return {
          orderState: state,
          replyText: lastGenerateReadbackText,
          toolLog,
          tier,
          forcedEscalation: false,
          newMessages: messages.slice(startLength),
        };
      }

      const forcingCall =
        stuckCall ??
        (unresolvedFindProductsAttempts >= UNRESOLVED_FIND_PRODUCTS_LIMIT ? lastUnresolvedFindProductsCall : null) ??
        (unresolvedResolveItemsAttempts >= UNRESOLVED_RESOLVE_ITEMS_LIMIT ? lastUnresolvedResolveItemsCall : null);
      if (forcingCall) {
        const { text, isClarification, clarificationKind } = buildForcedClarification(forcingCall, state.language);
        if (isClarification) state.pendingClarification = clarificationKind ?? "sku";
        return {
          orderState: state,
          replyText: text,
          toolLog,
          tier,
          forcedEscalation: false,
          newMessages: messages.slice(startLength),
        };
      }
    }
  } catch (err) {
    // Both providers are down (or retried and still failed) — degrade gracefully rather than
    // crash the call; this is exactly the kind of exception the live demo must survive.
    console.error("[llmClient] Both providers failed for this turn:", err.message);
    escalateToHuman(state.retailerId, state.callId, "provider_failure", err.message);
    return {
      orderState: state,
      replyText: localize("escalate_provider_failure", state.language),
      toolLog,
      tier,
      forcedEscalation: true,
      newMessages: messages.slice(startLength),
    };
  }

  // Order already placed this turn? There's a real success to report, not a failure — escalating
  // here would tell the retailer their already-successful order needs a human, which is both wrong
  // and needlessly alarming. Report it per Rule 24 instead of falling into the escalation below.
  if (state.orderPlaced && lastCreateOrderResult) {
    const text = orderSuccessText(lastCreateOrderResult, state.language);
    if (text) {
      return { orderState: state, replyText: text, toolLog, tier, forcedEscalation: false, newMessages: messages.slice(startLength) };
    }
  }

  // Exceeded the round-trip budget without a final answer — force a human handoff rather than guess.
  escalateToHuman(
    state.retailerId,
    state.callId,
    "tool_budget_exceeded",
    `Exceeded ${MAX_TOOL_ROUNDTRIPS} tool round-trips without a final answer. Last tools called: ${toolLog.slice(-5).map((t) => t.name).join(", ")}`
  );
  return {
    orderState: state,
    replyText: localize("escalate_budget_exceeded", state.language),
    toolLog,
    tier,
    forcedEscalation: true,
    newMessages: messages.slice(startLength),
  };
}

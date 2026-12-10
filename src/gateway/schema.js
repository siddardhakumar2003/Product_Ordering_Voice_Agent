/**
 * The LLM-facing tool registry: one zod schema per tool doubles as the runtime
 * validator for the model's arguments AND the generator of the JSON schema sent
 * to Groq/Gemini's OpenAI-compatible tool-calling API.
 *
 * Deliberately, retailerId/callId are NEVER part of a tool's LLM-facing schema —
 * they're injected from the current call's orderState by `runTool`, so the model
 * can never claim to act on a different retailer than the one actually on the call.
 */
import { z } from "zod";
import * as tools from "./tools.js";

const toolDefs = [
  {
    name: "find_products",
    description:
      "Look up SKU IDs from what the retailer actually said (brand, product name, pack size, e.g. 'Parachute 500 ml' or 'Parachute small bottle'). Always call this before check_stock/validate_quantity/upsert_order_line if you don't already have an exact skuId — never guess or invent a SKU ID. If more than one result comes back with different pack sizes or variants, ask the retailer to clarify before proceeding. ALWAYS write query in English/Latin script, transliterated, even when the retailer spoke Hindi or any other language — the catalog itself (brand/product name/pack size) is stored in Latin script, and this is a plain substring match against it, not a language model: a native-script query (e.g. 'साफोला गोल्ड') won't match anything by meaning, and worse, short leftover numeral terms can coincidentally match unrelated products, returning a wrong-looking 'ambiguous' result instead of a clean failure. Transliterate the sound, don't translate the meaning (e.g. the retailer's 'साफोला' becomes 'Saffola', not some other word).",
    schema: z.object({ query: z.string().describe("English/Latin-script transliteration of the retailer's words for the product, e.g. 'Parachute 500 ml' — never native script, even mid-Hindi-conversation") }),
    execute: (orderState, args) => {
      const result = tools.findProducts(args.query);
      // A more specific earlier query this call (e.g. "Saffola Gold 5 litre") can already have pinned
      // this down to one SKU in resolvedProducts; a later, vaguer query for the same brand (e.g. just
      // "Saffola Gold") then legitimately comes back ambiguous again from findProducts' own point of
      // view. Left alone, a model that doesn't trust its own earlier resolution re-searches back and
      // forth between the two phrasings instead of ever replying — the same failure as an exact
      // repeated call, just not byte-identical, so the DUPLICATE_CALL cache in llmClient.js never
      // catches it. Flag it the same way: a blunt inline note beats a prompt rule here.
      const alreadyResolved = result.filter((p) => orderState.resolvedProducts[p.skuId]);
      for (const p of result) orderState.resolvedProducts[p.skuId] = p;
      if (result.length > 1 && alreadyResolved.length > 0) {
        return {
          orderState,
          result: {
            matches: result,
            note: `AMBIGUOUS_BUT_ALREADY_RESOLVED: this matched ${result.length} products, but you already resolved this to ${alreadyResolved.map((p) => `${p.skuId} (${p.productName}, ${p.packSize})`).join(", ")} earlier this call via a more specific query — see resolvedProducts. Don't ask to disambiguate again or search again; use that SKU unless the retailer just said something that actually contradicts it.`,
          },
        };
      }
      return { orderState, result };
    },
  },
  {
    name: "check_stock",
    description:
      "Check live distributor stock for a SKU for the current retailer. Always call this before confirming any quantity.",
    schema: z.object({ skuId: z.string().describe("Product SKU ID, e.g. P001") }),
    execute: (orderState, args) => ({ orderState, result: tools.checkStock(orderState.retailerId, args.skuId) }),
  },
  {
    name: "get_purchase_history",
    description:
      "Get the current retailer's past orders, optionally filtered to one SKU. Requires identity to already be established on this call.",
    schema: z.object({ skuId: z.string().nullable().optional().describe("Optional SKU ID to filter to") }),
    execute: (orderState, args) => ({ orderState, result: tools.getPurchaseHistory(orderState, args.skuId ?? null) }),
  },
  {
    name: "get_recommendation_candidates",
    description:
      "Get the full pool of in-stock candidate products this retailer could be offered right now — each with its description, this retailer's own purchase history for it, its popularity across all retailers, and signals like preferred-brand match, co-purchase-with-context, upsell-sibling-of-context, and the business-given cross-sell hint. Nothing here is pre-ranked — decide for yourself which (if any) are worth pitching, then call offer_recommendations with your picks (at most 3). Requires identity to already be established. Allowed at most twice per call: once for the mandatory pre-readback attempt (Rule 19), and once more ONLY if the retailer later explicitly asks to see something else/new/different — never call it a second time just because the first pitch didn't land.",
    schema: z.object({
      contextSku: z.string().nullable().optional().describe("SKU just discussed/ordered, used to find upsell/cross-sell candidates related to it"),
    }),
    execute: (orderState, args) => {
      // Live calls showed the model re-checking candidates over and over after the retailer didn't
      // take anything from the first pitch — "nothing fits" (or "retailer declined") is a complete,
      // valid outcome of ONE attempt (Rule 18), not a reason to keep re-checking. An inline NOTE
      // alongside the real data wasn't enough — the model kept engaging with fresh-looking candidate
      // data anyway. So this mirrors generate_readback's own gate: once the attempt budget for THIS
      // call is used up, withhold the data entirely and return only the instruction — nothing left
      // to act on means nothing left to tempt a repeat.
      //
      // The budget is 2, not 1: a retailer who later says "dikhao kuch naya" ("show me something
      // new") after the mandatory opening pitch is asking a genuine, different question — blocking
      // that outright (the old behavior) left the model with no tool that could ever answer it,
      // which is what produced the stuck-loop/fallback-text bug this comment replaces. Still bounded
      // at 2, not unlimited, so a retailer asking repeatedly still gets redirected eventually instead
      // of the model looping forever.
      const CROSS_SELL_ATTEMPT_LIMIT = 2;
      const attempts = orderState.crossSellAttemptCount ?? 0;
      if (attempts >= CROSS_SELL_ATTEMPT_LIMIT) {
        return {
          orderState,
          result: {
            blocked: "cross_sell_already_attempted",
            message:
              "You've already used both cross-sell/upsell attempts this call (the mandatory opening one, and the one later explicit ask). Don't call this again for any reason, including the retailer not taking anything from either pitch — that's a fine, complete outcome. Tell the retailer you don't have anything further to suggest right now, and move on to whatever they're actually asking for (more items, the order summary, confirming).",
          },
        };
      }
      const result = tools.getRecommendationCandidates(orderState, args.contextSku ?? null);
      return { orderState: { ...orderState, crossSellAttempted: true, crossSellAttemptCount: attempts + 1 }, result };
    },
  },
  {
    name: "offer_recommendations",
    description:
      "Commit to pitching up to 3 specific products to the retailer, chosen from what get_recommendation_candidates returned — never pitch a SKU you haven't seen from that tool. For each pick, give a pitchType (cross_sell: a different product; upsell: a bigger pack of what they're already buying/asking about; replenishment: due again per their own history; new_product: they've never ordered it) and a one-line reason. Invalid or already-offered picks are dropped and reported back in the result, not silently accepted — check which were accepted before telling the retailer about something that got rejected.",
    schema: z.object({
      picks: z
        .array(
          z.object({
            skuId: z.string(),
            pitchType: z.enum(["cross_sell", "upsell", "replenishment", "new_product"]),
            reason: z.string().describe("Why this is a good fit for this retailer right now, in your own words"),
          })
        )
        .min(1)
        .max(3),
    }),
    execute: (orderState, args) => tools.offerRecommendations(orderState, args.picks),
  },
  {
    name: "validate_quantity",
    description:
      "Check whether a quantity/unit the retailer asked for is valid (in stock, meets minimum order quantity, correct selling unit) before adding it to the order.",
    schema: z.object({
      skuId: z.string(),
      quantityUnits: z.number().int(),
      sellingUnit: z.string().describe("The unit the retailer used, e.g. piece, box, litre, pack"),
    }),
    execute: (orderState, args) => ({
      orderState,
      result: tools.validateQuantity(args.skuId, args.quantityUnits, args.sellingUnit, orderState.retailerId),
    }),
  },
  {
    name: "upsert_order_line",
    description:
      "Add or update a line item in the current order for a SKU. Pass quantityUnits=0 to remove it. Updates, never duplicates, an existing line for the same SKU.",
    schema: z.object({
      skuId: z.string(),
      quantityUnits: z.number().int().nonnegative(),
      sellingUnit: z.string(),
    }),
    execute: (orderState, args) => {
      const { orderState: nextState, ...rest } = tools.upsertOrderLine(
        orderState,
        args.skuId,
        args.quantityUnits,
        args.sellingUnit
      );
      return { orderState: nextState, result: rest };
    },
  },
  {
    name: "resolve_order_items",
    description:
      "Preferred way to handle the retailer naming one or more products with quantities in one message — including replying to your own numbered product pitch. Pass ALL of them in one call as {query, quantityUnits} pairs, each query an English/Latin-script transliteration of the retailer's words for that item (don't resolve SKUs yourself first) — same reasoning as find_products: this is a plain substring match against a Latin-script catalog, not a language model, so a native-script query can silently come back wrong instead of failing cleanly. The harness resolves and validates each independently and writes anything valid straight to the cart. Each item comes back labeled: resolved:true (already added to the cart, nothing more to do for it) or resolved:false with a reason — 'not_found'/'ambiguous' means ask the retailer to clarify that item's product name specifically; 'below_moq'/'exceeds_stock'/'unit_mismatch'/'invalid_quantity' means tell them the specific problem (e.g. availableStockUnits) and ask them to adjust the quantity, not the product name. Don't call find_products/check_stock/upsert_order_line yourself for items you're about to pass here — this replaces that one-at-a-time loop.",
    schema: z.object({
      items: z
        .array(
          z.object({
            query: z.string().describe("English/Latin-script transliteration of the retailer's words for this product, e.g. 'Parachute 200 ml' — never native script"),
            quantityUnits: z.number().int().positive(),
          })
        )
        .min(1),
    }),
    execute: (orderState, args) => {
      const { orderState: nextState, result } = tools.resolveOrderItems(orderState, args.items);
      return { orderState: nextState, result };
    },
  },
  {
    name: "generate_readback",
    description:
      "Produce the mandatory order read-back summary that must be read to the retailer before asking for confirmation. Always call this before create_order, and read its text (or facts) to the retailer verbatim. Before the FIRST readback of a call, you must have already attempted a cross-sell/upsell recommendation (get_recommendation_candidates, then offer_recommendations if anything fits) — this call refuses otherwise and tells you so.",
    schema: z.object({}),
    execute: (orderState) => {
      // Enforced in code, not just prompted (Rule 19): the mandatory pre-readback cross-sell
      // attempt is a real sales-maximization requirement, not a nicety, so a model that skips
      // straight to the readback shouldn't be able to succeed at it. Only gates the FIRST readback
      // of a call (confirmationRequested false so far) — once a real attempt has happened, later
      // readbacks (e.g. after a cart change, Rule 23) are never blocked by this again. Deliberately
      // not a thrown GatewayError: that increments consecutiveToolErrors, which could force an
      // unrelated escalation over what's actually a sales nudge, not a failure.
      if (!orderState.confirmationRequested && !orderState.crossSellAttempted && orderState.lines.length > 0) {
        return {
          orderState,
          result: {
            blocked: "cross_sell_not_attempted",
            message:
              "Before this call's first readback, attempt a cross-sell/upsell recommendation first: call get_recommendation_candidates, then offer_recommendations with your top picks (up to 3) if anything genuinely fits — even 'nothing fits' only counts once you've actually looked. Call generate_readback again after that.",
          },
        };
      }
      const r = tools.generateReadback(orderState);
      return { orderState: r.orderState, result: { text: r.text, facts: r.facts } };
    },
  },
  {
    name: "create_order",
    description:
      "Finalize and save the order. Only succeeds if generate_readback was already called and the retailer then explicitly confirmed, with no changes to the order since.",
    schema: z.object({}),
    execute: (orderState) => {
      // suggestionPending (Rule 18a) means the pending readback's confirmation question was
      // bundled with a recommendation nudge, so turnLoop.js's deterministic yes/no gate
      // deliberately left "confirmed" for YOU to decide here, instead of a keyword match — calling
      // this tool, having read Rule 18a, IS that judgment call. Every other gate (a readback must
      // have actually been issued, lines must be unchanged since it) still applies in full below.
      const state = orderState.suggestionPending && orderState.confirmationRequested && !orderState.confirmed ? { ...orderState, confirmed: true } : orderState;
      const result = tools.createOrder(state);
      return { orderState: { ...state, orderPlaced: true }, result };
    },
  },
  {
    name: "request_callback",
    description: "Record that the retailer asked to be called back instead of ordering right now.",
    schema: z.object({
      window: z.string().nullable().optional().describe("Requested callback window, e.g. '17:00-19:00'"),
      reason: z.string().nullable().optional(),
    }),
    execute: (orderState, args) => ({
      orderState,
      result: tools.requestCallback(orderState.retailerId, orderState.callId, args.window, args.reason),
    }),
  },
  {
    name: "escalate_to_human",
    description:
      "Hand this call off to a human sales representative — e.g. the retailer asked for one, or you cannot resolve the request.",
    schema: z.object({ reason: z.string(), details: z.string().nullable().optional() }),
    execute: (orderState, args) => ({
      orderState,
      result: tools.escalateToHuman(orderState.retailerId, orderState.callId, args.reason, args.details),
    }),
  },
  {
    name: "log_complaint",
    description:
      "Record a retailer complaint for human follow-up. `summary` must be an actual written summary for a human rep reading it cold — not the retailer's raw words restated — covering what happened, which order/product if mentioned, and what the retailer wants done about it.",
    schema: z.object({
      summary: z.string().describe("A short, specific, human-readable summary — not a verbatim quote of the retailer's utterance."),
    }),
    execute: (orderState, args) => ({
      orderState,
      result: tools.logComplaint(orderState.retailerId, orderState.callId, args.summary, orderState),
    }),
  },
];

export const toolRegistry = new Map(toolDefs.map((t) => [t.name, t]));

/** The `tools` array to pass straight into a Groq/Gemini OpenAI-compatible chat-completions call. */
export function getToolSchemasForLlm() {
  return toolDefs.map((t) => {
    // eslint-disable-next-line no-unused-vars
    const { $schema, ...parameters } = z.toJSONSchema(t.schema);
    return {
      type: "function",
      function: { name: t.name, description: t.description, parameters },
    };
  });
}

/** Validates the model's arguments against the tool's zod schema, then executes it. */
export function runTool(name, orderState, rawArgs) {
  const def = toolRegistry.get(name);
  if (!def) throw new Error(`Unknown tool: ${name}`);
  const args = def.schema.parse(rawArgs ?? {});
  return def.execute(orderState, args);
}

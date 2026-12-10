import { z } from "zod";

/**
 * Domain row shapes (JSDoc only, no TypeScript) — mirror the SQLite schema in db.js.
 *
 * @typedef {Object} Retailer
 * @property {string} retailerId
 * @property {string} name
 * @property {string} city
 * @property {string} state
 * @property {string} preferredLanguage
 * @property {string} outletType
 * @property {string} segment
 * @property {string} distributorId
 * @property {string} contactId
 * @property {number} estimatedMonthlySalesInr
 *
 * @typedef {Object} Product
 * @property {string} skuId
 * @property {string} brand
 * @property {string} productName
 * @property {string} packSize
 * @property {string} category
 * @property {number} mrpInr
 * @property {number} distributorBillingPriceInr
 * @property {string} sellingUnit
 * @property {number} moqUnits
 *
 * @typedef {Object} PurchaseRecord
 * @property {string} transactionId
 * @property {string} retailerId
 * @property {string} skuId
 * @property {string} orderDate
 * @property {number} lastOrderQuantityUnits
 * @property {number} previousOrderQuantityUnits
 * @property {number} averageMonthlyQuantityUnits
 * @property {number} daysSinceLastOrder
 *
 * @typedef {Object} StockInfo
 * @property {string} distributorId
 * @property {string} skuId
 * @property {number} availableStockUnits
 * @property {("Available"|"Low stock"|"Out of stock")} stockStatus
 * @property {string} lastUpdated
 */

// ---- Order-state (shared, mutable per-call state) ----
// zod is used purely for runtime validation/defaults here, never for static typing.

export const OrderLine = z.object({
  skuId: z.string(),
  productName: z.string(),
  quantityUnits: z.number().int().positive(),
  sellingUnit: z.string(),
  unitPriceInr: z.number().nonnegative(),
  lineValueInr: z.number().nonnegative(),
  status: z.enum(["proposed", "confirmed"]),
});

export const OrderState = z.object({
  callId: z.string(),
  retailerId: z.string().nullable().default(null),
  distributorId: z.string().nullable().default(null),
  language: z.string().default("hi"),
  identityVerified: z.boolean().default(false),
  lines: z.array(OrderLine).default([]),
  crossSellOffered: z.array(z.string()).default([]),
  // Set the first time get_recommendation_candidates is called this call, regardless of whether
  // offer_recommendations ends up accepting anything. Distinct from crossSellOffered (accepted
  // SKUs only) on purpose: "genuinely nothing fits" is a valid outcome of a real attempt (Rule 18),
  // and offer_recommendations' schema requires at least one pick, so a true zero-fit outcome never
  // populates crossSellOffered at all — this flag is what tells a real attempt apart from no
  // attempt, which generate_readback's gate (below) needs to enforce the mandatory pre-readback check.
  crossSellAttempted: z.boolean().default(false),
  // How many times get_recommendation_candidates has actually run (not blocked) this call — the
  // mandatory pre-readback attempt counts as one; a bounded second attempt is allowed later ONLY
  // for a genuinely explicit retailer ask to see something else/new/different, never for the model
  // re-checking after a declined pitch. crossSellAttempted stays a plain boolean (generate_readback's
  // gate only ever needs "has at least one attempt happened"); this is the separate counter the
  // retry cap in schema.js actually enforces against.
  crossSellAttemptCount: z.number().default(0),
  // Whether the readback CURRENTLY awaiting a yes/no (confirmationRequested) embedded a
  // recommendation suggestion — recomputed fresh by every generateReadback call, never carried over
  // stale, since a later re-readback this call (e.g. after a cart change) may or may not still have
  // one. turnLoop.js's deterministic yes/no shortcut checks this: a plain "yes"/"no" is genuinely
  // ambiguous when a suggestion was bundled into the same question (confirm the order? / add this
  // too?), so that one reply needs the model's judgment instead of the deterministic gate.
  suggestionPending: z.boolean().default(false),
  // Permanent for the rest of the call once a suggestion has been surfaced once, so the
  // auto-computed fallback (see tools.js's pendingRecommendationSuggestion) never offers a SECOND,
  // different item on a later readback — "suggest once" per instruction, not once per readback.
  // Does not gate re-mentioning the model's own still-pending offer_recommendations pick (that one
  // is deliberately unconditional until resolved), only the deterministic auto-pick fallback.
  suggestionOfferedOnce: z.boolean().default(false),
  pendingClarification: z.enum(["unit", "quantity", "sku"]).nullable().default(null),
  confirmationRequested: z.boolean().default(false),
  confirmed: z.boolean().default(false),
  readbackHash: z.string().nullable().default(null),
  // Set once create_order succeeds; blocks a second create_order for this call (e.g. a retailer
  // repeating "yes, confirm" after already hearing success) from silently writing a duplicate order.
  orderPlaced: z.boolean().default(false),
  orderValueInr: z.number().default(0),
  callback: z
    .object({ window: z.string().optional(), reason: z.string().optional() })
    .nullable()
    .default(null),
  escalation: z
    .object({ reason: z.string().optional(), details: z.string().optional() })
    .nullable()
    .default(null),
  turnCount: z.number().int().nonnegative().default(0),
  consecutiveToolErrors: z.number().int().nonnegative().default(0),
  lastModelTier: z.enum(["small", "large"]).nullable().default(null),
  // Every SKU find_products has resolved so far THIS CALL (any turn), keyed by skuId — so a product
  // pitched in an earlier turn (e.g. a reorder-due pitch) doesn't need re-resolving via find_products
  // again later when the retailer finally accepts it; only state.history carries across turns by
  // default, and that's plain text, not a structured skuId the model can rely on without re-looking up.
  resolvedProducts: z
    .record(z.string(), z.object({ skuId: z.string(), brand: z.string(), productName: z.string(), packSize: z.string() }))
    .default({}),
  // Full raw conversation, grouped by turn: history[i] is every message one retailer utterance
  // produced (the user text, any assistant tool_calls + tool results, the final assistant reply) —
  // not just a user/assistant text summary, so a SKU or fact the model resolved via a tool call
  // several turns ago is still genuinely in context, not re-derived from scratch each time. Trimmed
  // by whole turns (never mid-exchange) in turnLoop.js. Business facts still live in the fields
  // above, never only here — this is conversational memory, not the source of truth.
  history: z.array(z.array(z.any())).default([]),
});

/** @param {string} callId @param {string} [retailerId] */
export function freshOrderState(callId, retailerId) {
  return OrderState.parse({ callId, retailerId: retailerId ?? null });
}

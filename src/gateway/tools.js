/**
 * Gateway tool functions — the only layer allowed to touch the DB on behalf of
 * the LLM. Every function re-validates independently of model intent (stock,
 * MOQ, unit match, pricing, the confirmation gate): rules live in code here,
 * never only in a prompt (the FastLane lesson this whole project is built on).
 */
import { randomUUID } from "node:crypto";
import { getDb } from "../db.js";
import { getRecommendationCandidates as getCandidates, suggestQuantity, isAvailable } from "../recommendation/engine.js";
import {
  validateQuantityAgainstProduct,
  productUnitInfo,
  computeLineValue,
  recomputeOrderValue,
  hashLines,
  canCreateOrder,
} from "./validators.js";

export class GatewayError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export class PermissionError extends GatewayError {
  constructor(message) {
    super("permission_denied", message);
  }
}

function getProduct(db, skuId) {
  const product = db.prepare(`SELECT * FROM products WHERE sku_id = ?`).get(skuId);
  if (!product) throw new GatewayError("not_found", `Unknown SKU: ${skuId}`);
  return product;
}

/** The only place distributorId is resolved for a retailer. */
export function lookupRetailer(retailerId) {
  const db = getDb();
  const retailer = db.prepare(`SELECT * FROM retailers WHERE retailer_id = ?`).get(retailerId);
  if (!retailer) throw new GatewayError("not_found", `Unknown retailer: ${retailerId}`);
  const prefs = db.prepare(`SELECT * FROM retailer_preferences WHERE retailer_id = ?`).get(retailerId);
  const preferredBrands = db
    .prepare(`SELECT brand FROM retailer_preferred_brands WHERE retailer_id = ?`)
    .all(retailerId)
    .map((r) => r.brand);

  return {
    retailerId: retailer.retailer_id,
    name: retailer.name,
    city: retailer.city,
    state: retailer.state,
    preferredLanguage: retailer.preferred_language,
    outletType: retailer.outlet_type,
    segment: retailer.segment,
    distributorId: retailer.distributor_id,
    contactId: retailer.contact_id,
    estimatedMonthlySalesInr: retailer.estimated_monthly_sales_inr,
    preferences: prefs
      ? {
          preferredCallingWindow: prefs.preferred_calling_window,
          purchaseFrequencyDays: prefs.purchase_frequency_days,
          typicalOrderValueInr: prefs.typical_order_value_inr,
          crossSellOpportunity: prefs.cross_sell_opportunity,
          doNotCallFlag: !!prefs.do_not_call_flag,
          preferredBrands,
        }
      : null,
  };
}

/**
 * Resolves a retailer's natural-language product reference (brand/name/pack size,
 * e.g. "Parachute 500 ml" or "Parachute small bottle") to real SKU IDs — the model
 * has no other way to go from what the retailer said to a skuId it can pass to
 * check_stock/validate_quantity/upsert_order_line. Catalog data only (not
 * retailer-specific), so no identity gate. Returns candidates ranked by how many
 * query terms matched; >1 result with different pack sizes is exactly the CS12
 * "SKU ambiguity" case the model is told to clarify before adding a line.
 */
export function findProducts(query) {
  const db = getDb();
  const terms = (query ?? "")
    .toLowerCase()
    // "200ml"/"5litre" (how retailers actually say/type pack sizes, with no space) otherwise never
    // matches the catalog's "200 ml"/"5 litre" (always stored with a space) via plain substring
    // matching below — every pack size of a product scored identically on brand+category alone and
    // came back "ambiguous" even though the retailer was already completely unambiguous. Splitting
    // a digit immediately followed by a letter into two terms lets "200" and "ml" each match the
    // catalog's spaced pack_size independently.
    .replace(/(\d)([a-z])/g, "$1 $2")
    .split(/\s+/)
    .filter(Boolean);
  if (terms.length === 0) return [];

  const products = db.prepare(`SELECT * FROM products`).all();
  const scored = products
    .map((p) => {
      // brand/productName/packSize identify a specific product; category/sellingUnit are generic
      // descriptive metadata that several unrelated products share (e.g. "Coconut oil" is the
      // category for Parachute's Jasmine/Aloe Vera variants too, not just plain Parachute Coconut
      // Oil) — weighting them equally made "parachute oil 200ml" tie 3 products on "oil" alone (it's
      // only actually IN the product name for one of them) and come back falsely "ambiguous".
      // Weighting them far lower means they can still break a genuine tie, but never create one.
      const identityHaystack = `${p.brand} ${p.product_name} ${p.pack_size}`.toLowerCase();
      const descriptiveHaystack = `${p.category} ${p.selling_unit}`.toLowerCase();
      const identityScore = terms.filter((t) => identityHaystack.includes(t)).length;
      const descriptiveScore = terms.filter((t) => descriptiveHaystack.includes(t)).length;
      const score = identityScore + descriptiveScore * 0.1;
      return { p, score };
    })
    .filter(({ score }) => score > 0);

  // Only the best-matching tier: an exact/near-exact match should win outright rather than
  // being buried among loosely-related products that share just one word (e.g. "ml" or "500").
  const maxScore = Math.max(...scored.map((s) => s.score));
  const best = scored.filter(({ score }) => score === maxScore);

  return best.map(({ p }) => ({
    skuId: p.sku_id,
    brand: p.brand,
    productName: p.product_name,
    packSize: p.pack_size,
    category: p.category,
    sellingUnit: p.selling_unit,
    moqUnits: p.moq_units,
  }));
}

/** Throws if identity hasn't been verified this call (CS15 guard). */
export function getPurchaseHistory(orderState, skuId = null) {
  if (!orderState.identityVerified) {
    throw new PermissionError("Identity not verified for this call; cannot access purchase history (CS15 guard).");
  }
  const db = getDb();
  if (skuId) {
    return db
      .prepare(`SELECT * FROM purchase_history WHERE retailer_id = ? AND sku_id = ? ORDER BY order_date DESC`)
      .all(orderState.retailerId, skuId);
  }
  return db
    .prepare(`SELECT * FROM purchase_history WHERE retailer_id = ? ORDER BY order_date DESC`)
    .all(orderState.retailerId);
}

/** Re-resolves distributorId from retailerId server-side; never trusts a bare distributorId argument. */
export function checkStock(retailerId, skuId) {
  const db = getDb();
  const retailer = db.prepare(`SELECT distributor_id FROM retailers WHERE retailer_id = ?`).get(retailerId);
  if (!retailer) throw new GatewayError("not_found", `Unknown retailer: ${retailerId}`);
  const stock = db
    .prepare(`SELECT * FROM distributor_inventory WHERE distributor_id = ? AND sku_id = ?`)
    .get(retailer.distributor_id, skuId);
  if (!stock) {
    throw new GatewayError("not_found", `No inventory record for SKU ${skuId} at distributor ${retailer.distributor_id}`);
  }
  return {
    distributorId: stock.distributor_id,
    skuId: stock.sku_id,
    availableStockUnits: stock.available_stock_units,
    stockStatus: stock.stock_status,
    lastUpdated: stock.last_updated,
  };
}

/** Throws if identity hasn't been verified (CS15); code caps maxItems at 1 regardless of what's requested (CS14). */
/**
 * Read-only: the full in-stock, not-already-offered candidate pool plus raw
 * signals (purchase history, popularity, co-purchase, upsell-sibling, the
 * business-given cross-sell hint) — nothing pre-ranked. The LLM decides which
 * (if any) are worth pitching; offerRecommendations() below is where its
 * picks actually get validated and committed.
 */
export function getRecommendationCandidates(orderState, contextSku = null) {
  if (!orderState.identityVerified) {
    throw new PermissionError("Identity not verified for this call; cannot generate recommendations (CS15 guard).");
  }
  const exclude = [...orderState.lines.map((l) => l.skuId), ...orderState.crossSellOffered];
  return getCandidates(orderState.retailerId, contextSku, exclude) ?? { retailerSignals: null, contextProduct: null, candidates: [] };
}

const MAX_RECOMMENDATION_OFFERS = 3;
const PITCH_TYPES = new Set(["cross_sell", "upsell", "replenishment", "new_product"]);

/**
 * Commits the model's picks (from get_recommendation_candidates) to the call —
 * the only place a pitched SKU is actually validated and recorded. A pick that
 * wasn't in the candidate pool (out of stock, below MOQ, already in cart,
 * already offered, or an unknown SKU) is dropped and reported back, never
 * silently accepted — same "re-validate independent of model intent" rule as
 * every other write in this gateway.
 */
export function offerRecommendations(orderState, picks) {
  if (!orderState.identityVerified) {
    throw new PermissionError("Identity not verified for this call; cannot offer recommendations (CS15 guard).");
  }
  const db = getDb();
  const retailer = db.prepare(`SELECT distributor_id FROM retailers WHERE retailer_id = ?`).get(orderState.retailerId);
  const excludeSet = new Set([...orderState.lines.map((l) => l.skuId), ...orderState.crossSellOffered]);

  const accepted = [];
  const rejected = [];
  for (const pick of picks.slice(0, MAX_RECOMMENDATION_OFFERS)) {
    const product = getProduct(db, pick.skuId);
    if (!product) {
      rejected.push({ skuId: pick.skuId, why: "unknown_sku" });
      continue;
    }
    if (excludeSet.has(pick.skuId) || accepted.some((a) => a.skuId === pick.skuId)) {
      rejected.push({ skuId: pick.skuId, why: "already_in_cart_or_already_offered" });
      continue;
    }
    if (!isAvailable(db, retailer.distributor_id, pick.skuId)) {
      rejected.push({ skuId: pick.skuId, why: "out_of_stock_or_below_moq" });
      continue;
    }
    accepted.push({
      skuId: product.sku_id,
      productName: product.product_name,
      packSize: product.pack_size,
      sellingUnit: product.selling_unit,
      unitPriceInr: product.distributor_billing_price_inr,
      pitchType: PITCH_TYPES.has(pick.pitchType) ? pick.pitchType : "cross_sell",
      reason: pick.reason ?? null,
      suggestedQuantityUnits: suggestQuantity(orderState.retailerId, product.sku_id),
    });
  }
  if (picks.length > MAX_RECOMMENDATION_OFFERS) {
    for (const extra of picks.slice(MAX_RECOMMENDATION_OFFERS)) {
      rejected.push({ skuId: extra.skuId, why: "exceeds_max_3_offers_per_call" });
    }
  }

  const nextState = accepted.length
    ? { ...orderState, crossSellOffered: [...orderState.crossSellOffered, ...accepted.map((a) => a.skuId)] }
    : orderState;

  return { orderState: nextState, result: { accepted, rejected } };
}

/** The box-vs-piece guard (CS07), stock cap (CS03/CS13), and MOQ check — one definition, checked at proposal AND write time. */
export function validateQuantity(skuId, quantityUnits, sellingUnit, retailerId) {
  const db = getDb();
  const product = getProduct(db, skuId);
  const stock = checkStock(retailerId, skuId);
  const result = validateQuantityAgainstProduct(
    {
      skuId: product.sku_id,
      sellingUnit: product.selling_unit,
      moqUnits: product.moq_units,
    },
    quantityUnits,
    sellingUnit,
    stock.availableStockUnits
  );
  return { ...result, product, stock };
}

/**
 * Structured, harness-verified multi-item resolution: the model hands over everything it understood
 * the retailer to want (one or more {query, quantityUnits} pairs — e.g. replying to the model's own
 * numbered product pitch, or just naming items directly) in ONE call, and the harness resolves each
 * against the real catalog/stock and writes anything that validates straight to the cart — instead
 * of the model looping its own find_products/check_stock/upsert_order_line calls one item at a time,
 * which is exactly the pattern that kept stalling on multi-item replies. Each item comes back labeled
 * resolved or not, with a specific reason (not_found, ambiguous, below_moq, exceeds_stock,
 * unit_mismatch, invalid_quantity) so the model can act precisely: the resolved ones are already in
 * the cart, "not_found"/"ambiguous" need the retailer to clarify the product name, and
 * "below_moq"/"exceeds_stock" need a specific quantity problem reported back — never a generic
 * "didn't work".
 */
export function resolveOrderItems(orderState, items) {
  if (!orderState.identityVerified) {
    throw new PermissionError("Identity not verified for this call; cannot resolve order items (CS15 guard).");
  }
  let state = orderState;
  const results = [];

  for (const item of items) {
    const matches = findProducts(item.query);
    for (const m of matches) state.resolvedProducts[m.skuId] = m;

    if (matches.length !== 1) {
      results.push({
        query: item.query,
        quantityUnits: item.quantityUnits,
        resolved: false,
        reason: matches.length === 0 ? "not_found" : "ambiguous",
        candidates: matches.length > 1 ? matches : undefined,
      });
      continue;
    }

    const match = matches[0];
    // quantityUnits here is always a count of the product's OWN selling unit — resolve_order_items
    // has no separate field for a unit the retailer stated in different words (unlike
    // validate_quantity/upsert_order_line, which take that as a model-supplied argument), so there's
    // no real ambiguity to reconcile. Passing match.sellingUnit's raw string straight back at itself
    // (e.g. "5-litre pack") used to fail unitMatches's canonicalization and always report
    // unit_mismatch — pass the product's own canonicalized unit instead so this check is a no-op here.
    const canonicalUnit = productUnitInfo({ sellingUnit: match.sellingUnit }).unit;
    const validation = validateQuantity(match.skuId, item.quantityUnits, canonicalUnit, state.retailerId);
    if (!validation.valid) {
      results.push({
        query: item.query,
        quantityUnits: item.quantityUnits,
        resolved: false,
        reason: validation.reason,
        skuId: match.skuId,
        productName: match.productName,
        packSize: match.packSize,
        availableStockUnits: validation.stock?.availableStockUnits,
        moqUnits: match.moqUnits,
      });
      continue;
    }

    const upserted = upsertOrderLine(state, match.skuId, item.quantityUnits, canonicalUnit);
    state = upserted.orderState;
    if (!upserted.ok) {
      // Shouldn't happen given validateQuantity just passed, but never silently claim success.
      results.push({ query: item.query, quantityUnits: item.quantityUnits, resolved: false, reason: upserted.reason ?? "error" });
      continue;
    }
    results.push({
      query: item.query,
      resolved: true,
      skuId: match.skuId,
      productName: match.productName,
      packSize: match.packSize,
      quantityUnits: item.quantityUnits,
      unitPriceInr: upserted.line.unitPriceInr,
      lineValueInr: upserted.line.lineValueInr,
    });
  }

  return { orderState: state, result: { items: results } };
}

/**
 * UPDATEs an existing line for that SKU rather than appending (CS04); quantityUnits === 0 removes
 * the line. Invalidates any prior readback (resets confirmed/confirmationRequested/readbackHash)
 * only when the line's content actually changes (CS17 — a later readback must cover the latest
 * state) — a model that redundantly re-submits the same quantity it just set must not wipe out a
 * readback/confirmation it (or the retailer) just produced moments earlier in the same turn.
 */
export function upsertOrderLine(orderState, skuId, quantityUnits, sellingUnit) {
  const db = getDb();

  if (quantityUnits === 0) {
    const hadLine = orderState.lines.some((l) => l.skuId === skuId);
    if (!hadLine) return { ok: true, removed: false, orderState };
    const lines = orderState.lines.filter((l) => l.skuId !== skuId);
    return {
      ok: true,
      removed: true,
      orderState: {
        ...orderState,
        lines,
        orderValueInr: recomputeOrderValue(lines),
        confirmed: false,
        confirmationRequested: false,
        readbackHash: null,
        suggestionPending: false,
      },
    };
  }

  const validation = validateQuantity(skuId, quantityUnits, sellingUnit, orderState.retailerId);
  if (!validation.valid) {
    return { ok: false, reason: validation.reason, orderState };
  }

  const product = validation.product;
  const lineValueInr = computeLineValue(quantityUnits, product.distributor_billing_price_inr);
  const newLine = {
    skuId,
    productName: product.product_name,
    quantityUnits,
    sellingUnit: product.selling_unit,
    unitPriceInr: product.distributor_billing_price_inr,
    lineValueInr,
    status: "proposed",
  };

  const existingIdx = orderState.lines.findIndex((l) => l.skuId === skuId);
  const existingLine = existingIdx >= 0 ? orderState.lines[existingIdx] : null;
  const unchanged = existingLine && existingLine.quantityUnits === newLine.quantityUnits && existingLine.sellingUnit === newLine.sellingUnit;
  if (unchanged) return { ok: true, line: existingLine, orderState };

  const lines = [...orderState.lines];
  if (existingIdx >= 0) lines[existingIdx] = newLine;
  else lines.push(newLine);

  return {
    ok: true,
    line: newLine,
    orderState: {
      ...orderState,
      lines,
      orderValueInr: recomputeOrderValue(lines),
      confirmed: false,
      confirmationRequested: false,
      readbackHash: null,
      suggestionPending: false,
    },
  };
}

/** ALWAYS recomputes from distributor_billing_price_inr (never MRP), even if a line was priced earlier. */
export function priceOrder(lines) {
  const db = getDb();
  const pricedLines = lines.map((line) => {
    const product = getProduct(db, line.skuId);
    const lineValueInr = computeLineValue(line.quantityUnits, product.distributor_billing_price_inr);
    return { ...line, unitPriceInr: product.distributor_billing_price_inr, lineValueInr };
  });
  return { lines: pricedLines, orderValueInr: recomputeOrderValue(pricedLines) };
}

const READBACK_TEMPLATES = {
  en: (lines, total, suggestion) => {
    const items = lines.map((l) => `${l.quantityUnits} ${l.sellingUnit} of ${l.productName}`).join(", ");
    // packSize is named explicitly (not just sellingUnit, which is often a generic "piece" shared
    // by every pack-size sibling of a product) — several catalog products only differ by pack size
    // (Livon Serum 50 ml/100 ml, Saffola Gold 1 litre/5 litre pack), so naming it here is the only
    // way the retailer's reply, and resolve_order_items itself, can land on the one SKU meant.
    const suggestionClause = suggestion
      ? ` By the way, would you also like to add ${suggestion.suggestedQuantityUnits} ${suggestion.sellingUnit} of ${suggestion.productName} (${suggestion.packSize})?`
      : "";
    return `Let me confirm your order: ${items}. Total value is Rs ${total}.${suggestionClause} Shall I place this order?`;
  },
  hi: (lines, total, suggestion) => {
    const items = lines.map((l) => `${l.productName} ke ${l.quantityUnits} ${l.sellingUnit}`).join(", ");
    const suggestionClause = suggestion
      ? ` Waise agar chahein to iske saath ${suggestion.productName} (${suggestion.packSize}) ke ${suggestion.suggestedQuantityUnits} ${suggestion.sellingUnit} bhi add kar sakte hain.`
      : "";
    return `Aapka order confirm kar loon: ${items}. Total value Rs ${total} hai.${suggestionClause} Kya main order place kar doon?`;
  },
};

// Deliberately duplicates part of the business-given weighting the plan originally sketched for
// this (3x the cross-sell hint, 2x preferred brand, 1x the rest) — ranking is normally the LLM's
// judgment call (get_recommendation_candidates/offer_recommendations), but the readback-embedded
// suggestion below must never be empty just because the model forgot to pitch anything, so this is
// the deterministic floor under that judgment call, not a replacement for it.
function scoreCandidate(c) {
  return (c.matchesCrossSellHint ? 3 : 0) + (c.isPreferredBrand ? 2 : 0) + (c.isDueForReplenishment ? 1 : 0) + (c.isCategoryComplementOfContext ? 1 : 0) + (c.isUpsellSiblingOfContext ? 1 : 0) + (c.isOftenCoPurchasedWithContext ? 1 : 0);
}

/**
 * A recommendation worth folding into the readback, in priority order:
 *  1. The model's own offer_recommendations pick (crossSellOffered) that isn't in the cart yet —
 *     checked unconditionally, every call, until it's actually resolved (added, or the call ends).
 *  2. Otherwise, the single highest-signal candidate computed deterministically right here — so
 *     the first order summary always carries a recommendation based on real signals, never only
 *     when the model happened to call offer_recommendations itself. Gated to once per call
 *     (suggestionOfferedOnce) so a retailer who didn't take it doesn't get a SECOND, different
 *     auto-pick on a later re-readback — "suggest once," not "suggest every readback."
 * Returns null if genuinely nothing scores above zero — "nothing fits" stays a valid outcome.
 */
function pendingRecommendationSuggestion(orderState) {
  const pendingSkuId = [...orderState.crossSellOffered].reverse().find((skuId) => !orderState.lines.some((l) => l.skuId === skuId));
  const db = getDb();
  // packSize travels alongside productName/sellingUnit because it's the ONLY field that actually
  // disambiguates several catalog products (Livon Serum 50 ml vs 100 ml, Saffola Gold 1 litre vs 5
  // litre both share sellingUnit "piece"/"pack") — a suggestion that names only the product, not
  // which pack, leaves the retailer unable to say yes to a SPECIFIC item, and resolve_order_items
  // then can't resolve it either (same ambiguity, just moved one step later into a stuck loop).
  if (pendingSkuId) {
    const product = getProduct(db, pendingSkuId);
    return {
      productName: product.product_name,
      packSize: product.pack_size,
      sellingUnit: product.selling_unit,
      suggestedQuantityUnits: suggestQuantity(orderState.retailerId, pendingSkuId),
    };
  }

  if (orderState.suggestionOfferedOnce || orderState.lines.length === 0) return null;
  const pool = getCandidates(orderState.retailerId, null, orderState.lines.map((l) => l.skuId));
  if (!pool?.candidates?.length) return null;
  const best = pool.candidates.reduce((top, c) => (scoreCandidate(c) > scoreCandidate(top) ? c : top));
  if (scoreCandidate(best) <= 0) return null;
  return { productName: best.productName, packSize: best.packSize, sellingUnit: best.sellingUnit, suggestedQuantityUnits: best.suggestedQuantityUnits };
}

/**
 * Deterministic for Hindi/English (never an LLM completion for the highest-stakes
 * sentence in the call). For the other 8 languages in the data, returns `text: null`
 * alongside the computed `facts` — the caller must have the LLM translate/phrase
 * those exact facts, never invent new ones (see plan Section 4 language-coverage note).
 */
export function generateReadback(orderState) {
  const priced = priceOrder(orderState.lines);
  const readbackHash = hashLines(orderState.lines);
  const template = READBACK_TEMPLATES[orderState.language];
  // Folded into the SAME sentence as the summary/confirmation-ask, not a separate exchange before or
  // after it — a validated-but-not-yet-added recommendation is worth one quick nudge right here,
  // where the retailer is already deciding what to confirm, rather than its own back-and-forth.
  const suggestion = orderState.orderPlaced ? null : pendingRecommendationSuggestion(orderState);
  const text = template ? template(priced.lines, priced.orderValueInr, suggestion) : null;

  // Once create_order has actually succeeded this call, these lines are a placed order, not a
  // pending one — a stray/redundant generate_readback call after that point (the model re-calling
  // it instead of just reporting create_order's own result, as happened live: order genuinely
  // created, then the model called generate_readback again and this unconditional confirmed:false
  // below silently undid the "confirmed" flag on an order that was already placed and paid for)
  // must not re-open a settled confirmation. Facts/text are still returned (harmless to show), but
  // confirmed/confirmationRequested/readbackHash are left exactly as they are post-order.
  if (orderState.orderPlaced) {
    return {
      text,
      facts: { lines: priced.lines, orderValueInr: priced.orderValueInr, suggestion },
      orderState: { ...orderState, lines: priced.lines, orderValueInr: priced.orderValueInr },
    };
  }

  return {
    text,
    // suggestion travels in facts too (not just baked into `text`) so a language without a
    // hand-written template still gets it: the model phrases facts into prose for those, and
    // suggestion is just as much a "given fact to restate," never invent" as lines/orderValueInr.
    facts: { lines: priced.lines, orderValueInr: priced.orderValueInr, suggestion },
    orderState: {
      ...orderState,
      lines: priced.lines,
      orderValueInr: priced.orderValueInr,
      confirmationRequested: true,
      confirmed: false,
      readbackHash,
      // Recomputed fresh every call (never OR'd with the previous value) — whether THIS readback,
      // the one about to be read out, bundled a suggestion into its confirmation question is exactly
      // what turnLoop.js's deterministic yes/no gate needs to know for THIS pending reply.
      suggestionPending: !!suggestion,
      suggestionOfferedOnce: orderState.suggestionOfferedOnce || !!suggestion,
    },
  };
}

/**
 * Throws unless confirmed && confirmationRequested && current lines hash === readbackHash
 * (canCreateOrder gate); re-validates stock/MOQ once more per line before writing.
 */
export function createOrder(orderState) {
  const gate = canCreateOrder(orderState);
  if (!gate.ok) {
    throw new GatewayError(gate.reason, `Cannot create order: ${gate.reason}`);
  }

  const db = getDb();
  for (const line of orderState.lines) {
    const product = getProduct(db, line.skuId);
    const stock = checkStock(orderState.retailerId, line.skuId);
    const result = validateQuantityAgainstProduct(
      { sellingUnit: product.selling_unit, moqUnits: product.moq_units },
      line.quantityUnits,
      line.sellingUnit,
      stock.availableStockUnits
    );
    if (!result.valid) {
      throw new GatewayError(result.reason, `Order line for ${line.skuId} failed final validation: ${result.reason}`);
    }
  }

  const orderId = `O-${randomUUID()}`;
  const createdAt = new Date().toISOString();
  const insOrder = db.prepare(
    `INSERT INTO orders (order_id, call_id, retailer_id, distributor_id, order_value_inr, confirmation_status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  );
  const insLine = db.prepare(
    `INSERT INTO order_lines (order_id, sku_id, quantity_units, unit_price_inr, line_value_inr) VALUES (?, ?, ?, ?, ?)`
  );
  // Without this, available_stock_units never reflects orders already placed this session, so a
  // second call for the same low-stock SKU would pass the exact same stock check the first call
  // just passed and oversell it (CS13 depends on stock actually running down, not staying static).
  const decStock = db.prepare(
    `UPDATE distributor_inventory SET available_stock_units = available_stock_units - ?, last_updated = ?
     WHERE distributor_id = ? AND sku_id = ?`
  );
  db.transaction(() => {
    insOrder.run(orderId, orderState.callId, orderState.retailerId, orderState.distributorId, orderState.orderValueInr, "confirmed", createdAt);
    for (const line of orderState.lines) {
      insLine.run(orderId, line.skuId, line.quantityUnits, line.unitPriceInr, line.lineValueInr);
      decStock.run(line.quantityUnits, createdAt, orderState.distributorId, line.skuId);
    }
  })();

  return {
    orderId,
    retailerId: orderState.retailerId,
    distributorId: orderState.distributorId,
    lines: orderState.lines,
    orderValueInr: orderState.orderValueInr,
    confirmationStatus: "confirmed",
    createdAt,
  };
}

/** Deterministic Rule-24-shaped success line (order ID, each item+qty, total, closing line) built
 * straight from createOrder's own result — never from model phrasing. Hindi/English only, mirroring
 * generateReadback's language-coverage limit above; other languages fall back to the English line.
 * Shared by the deterministic confirmation short-circuit (turnLoop.js) and the LLM-path backstop
 * (llmClient.js) that reports a real success if the model loops instead of saying so itself. */
export function orderSuccessText(result, language) {
  if (!result?.orderId || !Array.isArray(result?.lines)) return null;
  const items = result.lines.map((l) => `${l.quantityUnits} ${l.sellingUnit ?? "piece"} ${l.productName ?? l.skuId}`).join(", ");
  if (language === "hi") {
    return `Order confirm ho gaya, Order ID ${result.orderId}. ${items}. Total Rs ${result.orderValueInr}. Dhanyavaad, Marico ki taraf se!`;
  }
  return `Order confirmed, Order ID ${result.orderId}. ${items}. Total Rs ${result.orderValueInr}. Thank you, from Marico!`;
}

export function requestCallback(retailerId, callId, window, reason) {
  const db = getDb();
  const callbackId = `CB-${randomUUID()}`;
  db.prepare(
    `INSERT INTO callbacks (callback_id, call_id, retailer_id, requested_window, reason, created_at) VALUES (?, ?, ?, ?, ?, ?)`
  ).run(callbackId, callId, retailerId, window ?? null, reason ?? null, new Date().toISOString());
  return { callbackId, callId, retailerId, requestedWindow: window ?? null, reason: reason ?? null };
}

export function escalateToHuman(retailerId, callId, reason, details) {
  const db = getDb();
  const escalationId = `ESC-${randomUUID()}`;
  db.prepare(
    `INSERT INTO escalations (escalation_id, call_id, retailer_id, reason, details, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(escalationId, callId, retailerId, reason, details ?? null, "pending", new Date().toISOString());
  return { escalationId, callId, retailerId, reason, details: details ?? null, status: "pending" };
}

/**
 * Plain-text excerpt of the last few turns (retailer/agent lines only, tool calls stripped) —
 * grounding for a human rep reading a complaint summary, independent of whether the summary text
 * itself came from the model or from a keyword match with no model turn at all. Null if there's
 * no history yet (e.g. a complaint keyword on the very first turn of a call).
 */
function summarizeRecentTurns(history, maxTurns = 3) {
  if (!Array.isArray(history) || history.length === 0) return null;
  const lines = [];
  for (const turn of history.slice(-maxTurns)) {
    for (const msg of turn) {
      if (msg.role === "user") lines.push(`Retailer: ${msg.content}`);
      else if (msg.role === "assistant" && msg.content) lines.push(`Agent: ${msg.content}`);
    }
  }
  return lines.length ? lines.join("\n") : null;
}

/**
 * Registers the complaint in its own table (for complaint-specific reporting/follow-up) and
 * still raises the existing human-escalation record (reason fixed to "complaint" regardless of
 * what the caller passes) — the two are written together so neither can exist without the other.
 *
 * `summary` is meant to already be a human-readable summary (the model's own `log_complaint` call
 * is asked to write one; the deterministic keyword prefilter in turnLoop.js has no model turn to
 * draw one from, so it passes the raw triggering utterance instead) — either way, `state` (the
 * live orderState, optional) attaches a short recent-conversation excerpt as grounding context, so
 * a human rep always has more than a single out-of-context line to go on.
 */
export function logComplaint(retailerId, callId, summary, state) {
  const db = getDb();
  const complaintId = `CMP-${randomUUID()}`;
  const context = summarizeRecentTurns(state?.history);
  return db.transaction(() => {
    db.prepare(
      `INSERT INTO complaints (complaint_id, call_id, retailer_id, details, context, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(complaintId, callId, retailerId, summary, context, "open", new Date().toISOString());
    const escalationDetails = context ? `${summary}\n\nRecent conversation:\n${context}` : summary;
    const escalation = escalateToHuman(retailerId, callId, "complaint", escalationDetails);
    return { ...escalation, complaintId, details: summary, context };
  })();
}

/** All complaints logged for a retailer, most recent first — for human follow-up/reporting. */
export function getComplaints(retailerId) {
  const db = getDb();
  return db
    .prepare(`SELECT complaint_id, call_id, details, context, status, created_at FROM complaints WHERE retailer_id = ? ORDER BY created_at DESC`)
    .all(retailerId)
    .map((r) => ({
      complaintId: r.complaint_id,
      callId: r.call_id,
      details: r.details,
      context: r.context,
      status: r.status,
      createdAt: r.created_at,
    }));
}

/** CS16: retailer asked not to be called again — a deterministic pre-check in turnLoop.js, never a model decision. */
export function setDoNotCall(retailerId) {
  const db = getDb();
  db.prepare(`UPDATE retailer_preferences SET do_not_call_flag = 1 WHERE retailer_id = ?`).run(retailerId);
  return { retailerId, doNotCallFlag: true };
}

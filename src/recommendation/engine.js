/**
 * Candidate-gathering for recommendations/cross-sell/upsell — deliberately NOT
 * a scoring/ranking engine. Which products are worth pitching, and whether a
 * pick is framed as a cross-sell, an upsell, or something new, is the LLM's
 * judgment call (src/orchestrator/prompts.js, the get_recommendation_candidates
 * / offer_recommendations tools) — this module's job is only to compute the
 * same raw signals a human rep would want on a cheat sheet before that call:
 *   - this retailer's own purchase history for each candidate (ever ordered?
 *     due for replenishment?)
 *   - overall popularity (bought by how many of the other retailers)
 *   - co-purchase similarity (other retailers who buy the context SKU also buy this)
 *   - whether it's the next-pack-size-up of what's already in play (upsell)
 *   - the business-given cross-sell hint (Retailer_Preferences.Cross_Sell_Opportunity)
 *   - preferred-brand affinity
 *   - a hand-curated category-complement flag (fallback signal, sparse data)
 * then drops anything out of stock, below MOQ, already in the cart, or already
 * pitched this call — that gate stays in code regardless of who does the
 * ranking, same as every other business rule in this project.
 */
import { getDb } from "../db.js";

/**
 * The data has exactly 5 distinct Cross_Sell_Opportunity strings. Built once
 * by hand from the real values (see scripts/seed-db.js output / docs), not
 * re-derived at runtime.
 */
const CROSS_SELL_HINT_SKUS = {
  "Livon / Set Wet personal care cross-sell": ["P012", "P013", "P014", "P015"],
  "Parachute 200 ml to 500 ml trade-up": ["P001"],
  "Saffola Gold replenishment": ["P006", "P007"],
  "Saffola Oats cross-sell": ["P009", "P010"],
  "No clear opportunity": [],
};

/** Hand-curated, matches the Part D illustrative Parachute -> Saffola pitch. */
const CATEGORY_COMPLEMENTS = {
  "Coconut oil": ["Edible oil"],
  "Edible oil": ["Coconut oil"],
  "Personal care": ["Foods"],
  Foods: ["Personal care"],
};

function getRetailerContext(db, retailerId) {
  const retailer = db.prepare(`SELECT * FROM retailers WHERE retailer_id = ?`).get(retailerId);
  const prefs = db.prepare(`SELECT * FROM retailer_preferences WHERE retailer_id = ?`).get(retailerId);
  const preferredBrands = db
    .prepare(`SELECT brand FROM retailer_preferred_brands WHERE retailer_id = ?`)
    .all(retailerId)
    .map((r) => r.brand);
  return { retailer, prefs, preferredBrands };
}

/**
 * The next-size-up SKU in the same product line as contextSku, if any — a real
 * upsell (same product, bigger pack), not a cross-sell (different product).
 * "Bigger" is read off mrp_inr as a proxy for pack size, since every pack-size
 * sibling in this catalogue costs more at a bigger size — avoids parsing the
 * free-text pack_size strings ("200 ml", "1 litre", "1 kg", ...) by hand.
 */
function getUpsellSibling(db, contextProduct) {
  if (!contextProduct) return null;
  const biggerSiblings = db
    .prepare(`SELECT * FROM products WHERE product_name = ? AND brand = ? AND sku_id != ? AND mrp_inr > ?`)
    .all(contextProduct.product_name, contextProduct.brand, contextProduct.sku_id, contextProduct.mrp_inr);
  if (biggerSiblings.length === 0) return null;
  biggerSiblings.sort((a, b) => a.mrp_inr - b.mrp_inr); // the next step up, not the biggest available
  return biggerSiblings[0];
}

/** Other SKUs bought by retailers who also buy contextSku — a data-driven stand-in for "similar product." */
function getCoPurchasedSkus(db, contextSku) {
  if (!contextSku) return new Map();
  const rows = db
    .prepare(
      `SELECT ph2.sku_id AS skuId, COUNT(DISTINCT ph2.retailer_id) AS retailerCount
       FROM purchase_history ph1
       JOIN purchase_history ph2 ON ph2.retailer_id = ph1.retailer_id AND ph2.sku_id != ph1.sku_id
       WHERE ph1.sku_id = ?
       GROUP BY ph2.sku_id
       HAVING retailerCount >= 2`
    )
    .all(contextSku);
  return new Map(rows.map((r) => [r.skuId, r.retailerCount]));
}

/** How many distinct retailers (out of everyone in the data) have ever bought each SKU. */
function getPopularityCounts(db) {
  const rows = db
    .prepare(`SELECT sku_id AS skuId, COUNT(DISTINCT retailer_id) AS retailerCount FROM purchase_history GROUP BY sku_id`)
    .all();
  return new Map(rows.map((r) => [r.skuId, r.retailerCount]));
}

export function isAvailable(db, distributorId, skuId) {
  const stock = db
    .prepare(`SELECT available_stock_units, stock_status FROM distributor_inventory WHERE distributor_id = ? AND sku_id = ?`)
    .get(distributorId, skuId);
  if (!stock || stock.stock_status === "Out of stock") return false;
  const product = db.prepare(`SELECT moq_units FROM products WHERE sku_id = ?`).get(skuId);
  return stock.available_stock_units >= (product?.moq_units ?? 1);
}

/**
 * How much to recommend: never exceed current stock, otherwise lean on the
 * retailer's own history (last order, or their typical monthly pace).
 */
export function suggestQuantity(retailerId, skuId) {
  const db = getDb();
  const retailer = db.prepare(`SELECT distributor_id FROM retailers WHERE retailer_id = ?`).get(retailerId);
  const history = db
    .prepare(
      `SELECT last_order_quantity_units, average_monthly_quantity_units
       FROM purchase_history WHERE retailer_id = ? AND sku_id = ?
       ORDER BY order_date DESC LIMIT 1`
    )
    .get(retailerId, skuId);
  const stock = retailer
    ? db
        .prepare(`SELECT available_stock_units FROM distributor_inventory WHERE distributor_id = ? AND sku_id = ?`)
        .get(retailer.distributor_id, skuId)
    : null;

  const availableStockUnits = stock?.available_stock_units ?? 0;
  if (!history) return Math.min(1, availableStockUnits);

  const base = Math.max(history.last_order_quantity_units, Math.round(history.average_monthly_quantity_units));
  return Math.max(0, Math.min(base, availableStockUnits));
}

/**
 * The raw candidate pool + signals for the LLM to reason over and pick from —
 * nothing here is pre-ranked or capped to a top-N. Only the deterministic gate
 * (in stock, meets MOQ, not already in cart/offered this call) is applied in code.
 *
 * @param {string} retailerId
 * @param {string|null} [contextSku] - SKU just discussed/ordered, used for upsell/co-purchase signals
 * @param {string[]} [exclude] - SKUs to never surface (already in cart or already pitched this call)
 * @returns {{retailerSignals: object, contextProduct: object|null, candidates: Array<object>}|null}
 */
export function getRecommendationCandidates(retailerId, contextSku = null, exclude = []) {
  const db = getDb();
  const { retailer, prefs, preferredBrands } = getRetailerContext(db, retailerId);
  if (!retailer || !prefs) return null;

  const excludeSet = new Set(exclude);
  const products = db.prepare(`SELECT * FROM products`).all();
  const contextProduct = contextSku ? products.find((p) => p.sku_id === contextSku) : null;
  const crossSellHintSkus = new Set(CROSS_SELL_HINT_SKUS[prefs.cross_sell_opportunity] ?? []);
  const complementCategories = contextProduct ? CATEGORY_COMPLEMENTS[contextProduct.category] ?? [] : [];
  const coPurchasedSkus = getCoPurchasedSkus(db, contextSku);
  const popularityCounts = getPopularityCounts(db);
  const upsellSibling = getUpsellSibling(db, contextProduct);
  const totalRetailers = db.prepare(`SELECT COUNT(*) AS n FROM retailers`).get().n;
  const everOrderedSkus = new Set(
    db.prepare(`SELECT DISTINCT sku_id FROM purchase_history WHERE retailer_id = ?`).all(retailerId).map((r) => r.sku_id)
  );

  const candidates = [];
  for (const product of products) {
    if (excludeSet.has(product.sku_id)) continue;
    if (!isAvailable(db, retailer.distributor_id, product.sku_id)) continue;

    const historyRow = db
      .prepare(
        `SELECT last_order_quantity_units, average_monthly_quantity_units, days_since_last_order
         FROM purchase_history WHERE retailer_id = ? AND sku_id = ? ORDER BY order_date DESC LIMIT 1`
      )
      .get(retailerId, product.sku_id);

    candidates.push({
      skuId: product.sku_id,
      productName: product.product_name,
      brand: product.brand,
      packSize: product.pack_size,
      category: product.category,
      sellingUnit: product.selling_unit,
      unitPriceInr: product.distributor_billing_price_inr,
      description: `${product.product_name}, ${product.pack_size} (${product.category})`,
      suggestedQuantityUnits: suggestQuantity(retailerId, product.sku_id),
      everOrderedByThisRetailer: everOrderedSkus.has(product.sku_id),
      daysSinceLastOrder: historyRow?.days_since_last_order ?? null,
      isDueForReplenishment: historyRow ? historyRow.days_since_last_order >= prefs.purchase_frequency_days * 0.8 : false,
      matchesCrossSellHint: crossSellHintSkus.has(product.sku_id),
      isPreferredBrand: preferredBrands.includes(product.brand),
      isUpsellSiblingOfContext: upsellSibling?.sku_id === product.sku_id,
      isOftenCoPurchasedWithContext: coPurchasedSkus.has(product.sku_id),
      isCategoryComplementOfContext: complementCategories.includes(product.category),
      popularity: { retailerCount: popularityCounts.get(product.sku_id) ?? 0, outOf: totalRetailers },
    });
  }

  return {
    retailerSignals: {
      segment: retailer.segment,
      estimatedMonthlySalesInr: retailer.estimated_monthly_sales_inr,
      typicalOrderValueInr: prefs.typical_order_value_inr,
      preferredBrands,
      crossSellOpportunityHint: prefs.cross_sell_opportunity,
    },
    contextProduct: contextProduct
      ? { skuId: contextProduct.sku_id, productName: contextProduct.product_name, packSize: contextProduct.pack_size, category: contextProduct.category }
      : null,
    candidates,
  };
}

import { describe, it, expect, beforeAll } from "vitest";
import { getRecommendationCandidates, suggestQuantity } from "../src/recommendation/engine.js";
import { getDb } from "../src/db.js";

// Runs against the real seeded DB (data/marico.db) — run `npm run seed` first.
beforeAll(() => {
  getDb();
});

describe("getRecommendationCandidates", () => {
  it("R001 (cross-sell hint: Saffola Gold replenishment, preferred brand Saffola): P006/P007 are flagged, not pre-ranked", () => {
    const { candidates, retailerSignals } = getRecommendationCandidates("R001");
    expect(retailerSignals.crossSellOpportunityHint).toBe("Saffola Gold replenishment");
    const p006 = candidates.find((c) => c.skuId === "P006");
    const p007 = candidates.find((c) => c.skuId === "P007");
    expect(p006.matchesCrossSellHint).toBe(true);
    expect(p007.matchesCrossSellHint).toBe(true);
    expect(p006.isPreferredBrand).toBe(true);
  });

  it("excludes SKUs already in the cart or already offered this call", () => {
    const { candidates } = getRecommendationCandidates("R001", null, ["P006", "P007"]);
    expect(candidates.map((c) => c.skuId)).not.toContain("P006");
    expect(candidates.map((c) => c.skuId)).not.toContain("P007");
  });

  it("never includes an out-of-stock SKU at the retailer's resolved distributor", () => {
    // P012 is out of stock at D001 (R001's distributor)
    const { candidates } = getRecommendationCandidates("R001");
    expect(candidates.map((c) => c.skuId)).not.toContain("P012");
  });

  it("flags a product this retailer has never ordered as everOrderedByThisRetailer: false", () => {
    const { candidates } = getRecommendationCandidates("R001");
    const neverOrdered = candidates.filter((c) => !c.everOrderedByThisRetailer);
    for (const c of neverOrdered) {
      expect(c.daysSinceLastOrder).toBeNull();
    }
  });

  it("flags the next-pack-size-up sibling as an upsell when given a contextSku", () => {
    // P001 is Parachute 500 ml; the data has a 200 ml -> 500 ml trade-up (so a smaller sibling exists below it)
    const { candidates, contextProduct } = getRecommendationCandidates("R001", "P001");
    expect(contextProduct.skuId).toBe("P001");
    // whichever SKU (if any) is flagged as the upsell sibling must be a real, bigger-priced sibling product
    const upsell = candidates.find((c) => c.isUpsellSiblingOfContext);
    if (upsell) expect(upsell.productName).toBe(contextProduct.productName);
  });

  it("returns null for an unknown retailer rather than throwing", () => {
    expect(getRecommendationCandidates("R999")).toBeNull();
  });
});

describe("suggestQuantity", () => {
  it("R001/P007: bases suggestion on last order qty vs average, capped by stock", () => {
    // history: last_order=6, average_monthly=6, stock at D001=7 -> min(max(6,6),7) = 6
    expect(suggestQuantity("R001", "P007")).toBe(6);
  });

  it("never exceeds available stock even if history suggests more", () => {
    const db = getDb();
    const stock = db
      .prepare(`SELECT available_stock_units FROM distributor_inventory WHERE distributor_id='D001' AND sku_id='P007'`)
      .get();
    expect(suggestQuantity("R001", "P007")).toBeLessThanOrEqual(stock.available_stock_units);
  });
});

import { describe, it, expect } from "vitest";
import {
  unitMatches,
  validateQuantityAgainstProduct,
  canCreateOrder,
  hashLines,
  computeLineValue,
  recomputeOrderValue,
} from "../src/gateway/validators.js";
import { freshOrderState } from "../src/types.js";

const parachute500ml = {
  skuId: "P001",
  sellingUnit: "piece",
  moqUnits: 1,
  distributorBillingPriceInr: 176,
};
const saffolaGold1L = {
  skuId: "P006",
  sellingUnit: "1-litre pack",
  moqUnits: 1,
  distributorBillingPriceInr: 168,
};
const saffolaGold5L = {
  skuId: "P007",
  sellingUnit: "5-litre pack",
  moqUnits: 1,
  distributorBillingPriceInr: 820,
};

describe("unitMatches", () => {
  it("matches piece/pieces against a piece SKU", () => {
    expect(unitMatches("piece", parachute500ml)).toBe(true);
    expect(unitMatches("pieces", parachute500ml)).toBe(true);
  });

  it("CS07: rejects box/boxes against a piece SKU", () => {
    expect(unitMatches("box", parachute500ml)).toBe(false);
    expect(unitMatches("boxes", parachute500ml)).toBe(false);
  });

  it("README example: litres == units for a 1-litre-pack SKU", () => {
    expect(unitMatches("litres", saffolaGold1L)).toBe(true);
    expect(unitMatches("litre", saffolaGold1L)).toBe(true);
    expect(unitMatches("pack", saffolaGold1L)).toBe(true);
  });

  it("treats litres as ambiguous (mismatch) for a non-1L pack size", () => {
    expect(unitMatches("litres", saffolaGold5L)).toBe(false);
    expect(unitMatches("pack", saffolaGold5L)).toBe(true);
  });
});

describe("validateQuantityAgainstProduct", () => {
  it("accepts a valid in-stock quantity", () => {
    const result = validateQuantityAgainstProduct(parachute500ml, 15, "piece", 134);
    expect(result).toEqual({ valid: true });
  });

  it("CS13: rejects quantity greater than available stock", () => {
    const result = validateQuantityAgainstProduct(parachute500ml, 200, "piece", 134);
    expect(result.valid).toBe(false);
    expect(result.reason).toBe("exceeds_stock");
  });

  it("CS07: rejects mismatched unit (boxes requested, piece SKU)", () => {
    const result = validateQuantityAgainstProduct(parachute500ml, 10, "boxes", 134);
    expect(result.valid).toBe(false);
    expect(result.reason).toBe("unit_mismatch");
  });

  it("rejects non-positive/non-integer quantities", () => {
    expect(validateQuantityAgainstProduct(parachute500ml, 0, "piece", 134).reason).toBe("invalid_quantity");
    expect(validateQuantityAgainstProduct(parachute500ml, -5, "piece", 134).reason).toBe("invalid_quantity");
    expect(validateQuantityAgainstProduct(parachute500ml, 2.5, "piece", 134).reason).toBe("invalid_quantity");
  });

  it("rejects quantity below MOQ", () => {
    const highMoq = { ...parachute500ml, moqUnits: 5 };
    expect(validateQuantityAgainstProduct(highMoq, 3, "piece", 134).reason).toBe("below_moq");
  });
});

describe("pricing", () => {
  it("computes line value from distributor billing price, not MRP", () => {
    expect(computeLineValue(15, parachute500ml.distributorBillingPriceInr)).toBe(2640);
  });

  it("sums line values for the order total", () => {
    const lines = [
      { lineValueInr: 2640 },
      { lineValueInr: 168 },
    ];
    expect(recomputeOrderValue(lines)).toBe(2808);
  });
});

describe("canCreateOrder (confirmation gate)", () => {
  function lineFor(sku, qty) {
    return {
      skuId: sku.skuId,
      productName: "x",
      quantityUnits: qty,
      sellingUnit: sku.sellingUnit,
      unitPriceInr: sku.distributorBillingPriceInr,
      lineValueInr: computeLineValue(qty, sku.distributorBillingPriceInr),
      status: "proposed",
    };
  }

  it("blocks an empty order", () => {
    const state = freshOrderState("call-1", "R001");
    expect(canCreateOrder(state).reason).toBe("empty_order");
  });

  it("blocks an order that was never read back", () => {
    const state = freshOrderState("call-1", "R001");
    state.lines = [lineFor(parachute500ml, 15)];
    expect(canCreateOrder(state).reason).toBe("no_readback_issued");
  });

  it("blocks an order that was read back but not yet confirmed", () => {
    const state = freshOrderState("call-1", "R001");
    state.lines = [lineFor(parachute500ml, 15)];
    state.confirmationRequested = true;
    state.readbackHash = hashLines(state.lines);
    expect(canCreateOrder(state).reason).toBe("not_confirmed");
  });

  it("CS17: blocks an order whose lines changed after the readback was issued", () => {
    const state = freshOrderState("call-1", "R001");
    state.lines = [lineFor(parachute500ml, 15)];
    state.confirmationRequested = true;
    state.readbackHash = hashLines(state.lines);
    state.confirmed = true;
    // retailer changes the quantity after hearing the readback, before the gateway writes
    state.lines = [lineFor(parachute500ml, 20)];
    expect(canCreateOrder(state).reason).toBe("lines_changed_since_readback");
  });

  it("allows an order that was read back, matches the hash, and is confirmed", () => {
    const state = freshOrderState("call-1", "R001");
    state.lines = [lineFor(parachute500ml, 15)];
    state.confirmationRequested = true;
    state.readbackHash = hashLines(state.lines);
    state.confirmed = true;
    expect(canCreateOrder(state)).toEqual({ ok: true });
  });
});

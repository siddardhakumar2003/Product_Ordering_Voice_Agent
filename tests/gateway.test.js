import { describe, it, expect, beforeEach } from "vitest";
import { randomUUID } from "node:crypto";
import {
  lookupRetailer,
  findProducts,
  getPurchaseHistory,
  checkStock,
  getRecommendationCandidates,
  offerRecommendations,
  validateQuantity,
  upsertOrderLine,
  priceOrder,
  generateReadback,
  createOrder,
  requestCallback,
  escalateToHuman,
  logComplaint,
  GatewayError,
  PermissionError,
} from "../src/gateway/tools.js";
import { freshOrderState } from "../src/types.js";
import { getDb } from "../src/db.js";

// Runs against the real seeded DB (data/marico.db) — run `npm run seed` first.

function newCall(retailerId = "R001") {
  const callId = `call-${randomUUID()}`;
  const db = getDb();
  db.prepare(`INSERT INTO calls (call_id, retailer_id, started_at, status) VALUES (?, ?, ?, ?)`).run(
    callId,
    retailerId,
    new Date().toISOString(),
    "in_progress"
  );
  const state = freshOrderState(callId, retailerId);
  state.distributorId = "D001";
  return state;
}

describe("lookupRetailer", () => {
  it("resolves R001's distributor and preferences", () => {
    const profile = lookupRetailer("R001");
    expect(profile.distributorId).toBe("D001");
    expect(profile.preferences.doNotCallFlag).toBe(true);
    expect(profile.preferences.preferredBrands).toContain("Saffola");
  });

  it("throws GatewayError for an unknown retailer", () => {
    expect(() => lookupRetailer("R999")).toThrow(GatewayError);
  });
});

describe("findProducts", () => {
  it("resolves a natural-language reference to the right SKU", () => {
    const results = findProducts("Parachute 500 ml");
    expect(results.map((r) => r.skuId)).toContain("P001");
  });

  it("CS12: returns multiple candidates when the pack size is ambiguous", () => {
    const results = findProducts("Parachute");
    const packSizes = new Set(results.filter((r) => r.brand === "Parachute").map((r) => r.packSize));
    expect(packSizes.size).toBeGreaterThan(1);
  });

  it("returns [] for a query with no matches", () => {
    expect(findProducts("completely made up nonexistent thing")).toEqual([]);
  });

  it("returns [] for an empty query rather than the whole catalog", () => {
    expect(findProducts("")).toEqual([]);
  });
});

describe("getPurchaseHistory (CS15 identity guard)", () => {
  it("throws PermissionError when identity is not verified", () => {
    const state = newCall();
    expect(() => getPurchaseHistory(state)).toThrow(PermissionError);
  });

  it("returns history once identity is verified", () => {
    const state = newCall();
    state.identityVerified = true;
    expect(getPurchaseHistory(state).length).toBeGreaterThan(0);
  });
});

describe("checkStock", () => {
  it("re-resolves distributorId from retailerId and returns live stock", () => {
    const stock = checkStock("R001", "P001");
    expect(stock.distributorId).toBe("D001");
    expect(stock.stockStatus).toBe("Available");
    expect(stock.availableStockUnits).toBeGreaterThan(0);
  });
});

describe("getRecommendationCandidates (CS15 guard)", () => {
  it("throws PermissionError when identity is not verified", () => {
    const state = newCall();
    expect(() => getRecommendationCandidates(state)).toThrow(PermissionError);
  });

  it("returns the full in-stock candidate pool, unranked, once identity is verified", () => {
    const state = newCall();
    state.identityVerified = true;
    const { candidates } = getRecommendationCandidates(state);
    expect(candidates.length).toBeGreaterThan(1);
    expect(candidates.map((c) => c.skuId)).not.toContain("P012"); // out of stock at D001
  });
});

describe("offerRecommendations (CS15 guard + CS14 three-pick cap)", () => {
  it("throws PermissionError when identity is not verified", () => {
    const state = newCall();
    expect(() => offerRecommendations(state, [{ skuId: "P006", pitchType: "cross_sell", reason: "test" }])).toThrow(
      PermissionError
    );
  });

  it("accepts a valid, in-stock pick and records it in crossSellOffered", () => {
    const state = newCall();
    state.identityVerified = true;
    const { orderState, result } = offerRecommendations(state, [{ skuId: "P006", pitchType: "cross_sell", reason: "test" }]);
    expect(result.accepted.map((a) => a.skuId)).toEqual(["P006"]);
    expect(result.rejected).toEqual([]);
    expect(orderState.crossSellOffered).toContain("P006");
  });

  it("rejects an out-of-stock pick (P012 at D001) without throwing", () => {
    const state = newCall();
    state.identityVerified = true;
    const { orderState, result } = offerRecommendations(state, [{ skuId: "P012", pitchType: "cross_sell", reason: "test" }]);
    expect(result.accepted).toEqual([]);
    expect(result.rejected[0]).toMatchObject({ skuId: "P012", why: "out_of_stock_or_below_moq" });
    expect(orderState.crossSellOffered).not.toContain("P012");
  });

  it("rejects a SKU already offered this call", () => {
    const state = newCall();
    state.identityVerified = true;
    state.crossSellOffered = ["P006"];
    const { result } = offerRecommendations(state, [{ skuId: "P006", pitchType: "cross_sell", reason: "test" }]);
    expect(result.accepted).toEqual([]);
    expect(result.rejected[0]).toMatchObject({ skuId: "P006", why: "already_in_cart_or_already_offered" });
  });

  it("CS14: caps at 3 picks even if more are sent, rejecting the rest", () => {
    const state = newCall();
    state.identityVerified = true;
    const picks = ["P006", "P007", "P009", "P010"].map((skuId) => ({ skuId, pitchType: "cross_sell", reason: "test" }));
    const { result } = offerRecommendations(state, picks);
    expect(result.accepted.length).toBeLessThanOrEqual(3);
    expect(result.rejected.some((r) => r.skuId === "P010" && r.why === "exceeds_max_3_offers_per_call")).toBe(true);
  });
});

describe("validateQuantity", () => {
  it("CS13: rejects a quantity greater than available stock (P012 is out of stock at D001)", () => {
    const result = validateQuantity("P012", 1, "piece", "R001");
    expect(result.valid).toBe(false);
    expect(result.reason).toBe("exceeds_stock");
  });

  it("CS07: rejects a unit mismatch", () => {
    const result = validateQuantity("P001", 5, "box", "R001");
    expect(result.valid).toBe(false);
    expect(result.reason).toBe("unit_mismatch");
  });

  it("accepts a valid quantity", () => {
    const result = validateQuantity("P001", 5, "piece", "R001");
    expect(result.valid).toBe(true);
  });
});

describe("upsertOrderLine (CS04 update-not-append, CS17 readback invalidation)", () => {
  it("adds a new line and prices it from distributor billing price", () => {
    const state = newCall();
    const { ok, orderState } = upsertOrderLine(state, "P001", 5, "piece");
    expect(ok).toBe(true);
    expect(orderState.lines).toHaveLength(1);
    expect(orderState.lines[0].unitPriceInr).toBe(176);
    expect(orderState.lines[0].lineValueInr).toBe(880);
  });

  it("CS04: updates the existing line for a SKU instead of appending", () => {
    let state = newCall();
    state = upsertOrderLine(state, "P001", 10, "piece").orderState;
    state = upsertOrderLine(state, "P001", 15, "piece").orderState;
    expect(state.lines).toHaveLength(1);
    expect(state.lines[0].quantityUnits).toBe(15);
  });

  it("qty=0 removes the line", () => {
    let state = newCall();
    state = upsertOrderLine(state, "P001", 10, "piece").orderState;
    state = upsertOrderLine(state, "P001", 0, "piece").orderState;
    expect(state.lines).toHaveLength(0);
  });

  it("CS17: invalidates a prior readback when lines change afterward", () => {
    let state = newCall();
    state = upsertOrderLine(state, "P001", 10, "piece").orderState;
    state = generateReadback(state).orderState;
    expect(state.confirmationRequested).toBe(true);
    state.confirmed = true;

    state = upsertOrderLine(state, "P001", 15, "piece").orderState;
    expect(state.confirmationRequested).toBe(false);
    expect(state.confirmed).toBe(false);
    expect(state.readbackHash).toBeNull();
  });

  it("rejects an invalid quantity without mutating lines", () => {
    const state = newCall();
    const { ok, reason, orderState } = upsertOrderLine(state, "P012", 1, "piece");
    expect(ok).toBe(false);
    expect(reason).toBe("exceeds_stock");
    expect(orderState.lines).toHaveLength(0);
  });
});

describe("priceOrder", () => {
  it("always recomputes from distributor_billing_price_inr, ignoring a stale unitPriceInr", () => {
    const staleLine = { skuId: "P001", quantityUnits: 2, unitPriceInr: 99999, lineValueInr: 199998 };
    const priced = priceOrder([staleLine]);
    expect(priced.lines[0].unitPriceInr).toBe(176);
    expect(priced.lines[0].lineValueInr).toBe(352);
    expect(priced.orderValueInr).toBe(352);
  });
});

describe("generateReadback", () => {
  it("produces deterministic Hindi text and sets the confirmation gate fields", () => {
    let state = newCall();
    state = upsertOrderLine(state, "P001", 5, "piece").orderState;
    const result = generateReadback(state);
    expect(result.text).toContain("confirm");
    expect(result.orderState.confirmationRequested).toBe(true);
    expect(result.orderState.confirmed).toBe(false);
    expect(result.orderState.readbackHash).not.toBeNull();
  });
});

describe("createOrder (confirmation gate)", () => {
  it("throws if the order was never read back or confirmed", () => {
    let state = newCall();
    state = upsertOrderLine(state, "P001", 5, "piece").orderState;
    expect(() => createOrder(state)).toThrow(GatewayError);
  });

  it("throws if lines changed after the readback (CS17)", () => {
    let state = newCall();
    state = upsertOrderLine(state, "P001", 5, "piece").orderState;
    state = generateReadback(state).orderState;
    state.confirmed = true;
    state = upsertOrderLine(state, "P001", 6, "piece").orderState; // invalidates readback again
    expect(() => createOrder(state)).toThrow(GatewayError);
  });

  it("writes orders + order_lines once properly confirmed", () => {
    let state = newCall();
    state = upsertOrderLine(state, "P001", 5, "piece").orderState;
    state = generateReadback(state).orderState;
    state.confirmed = true;

    const order = createOrder(state);
    expect(order.confirmationStatus).toBe("confirmed");

    const db = getDb();
    const row = db.prepare(`SELECT * FROM orders WHERE order_id = ?`).get(order.orderId);
    expect(row.retailer_id).toBe("R001");
    expect(row.order_value_inr).toBe(880);
    const lines = db.prepare(`SELECT * FROM order_lines WHERE order_id = ?`).all(order.orderId);
    expect(lines).toHaveLength(1);
    expect(lines[0].sku_id).toBe("P001");
  });
});

describe("callbacks, escalation, complaints", () => {
  it("requestCallback writes a callback row", () => {
    const state = newCall();
    const cb = requestCallback(state.retailerId, state.callId, "17:00-19:00", "busy, call later");
    const db = getDb();
    const row = db.prepare(`SELECT * FROM callbacks WHERE callback_id = ?`).get(cb.callbackId);
    expect(row.requested_window).toBe("17:00-19:00");
  });

  it("escalateToHuman writes an escalation row", () => {
    const state = newCall();
    const esc = escalateToHuman(state.retailerId, state.callId, "human_request", "asked for manager");
    const db = getDb();
    const row = db.prepare(`SELECT * FROM escalations WHERE escalation_id = ?`).get(esc.escalationId);
    expect(row.reason).toBe("human_request");
  });

  it("logComplaint always fixes the reason to 'complaint'", () => {
    const state = newCall();
    const esc = logComplaint(state.retailerId, state.callId, "wrong quantity last time");
    expect(esc.reason).toBe("complaint");
  });

  it("logComplaint also writes its own row in the complaints table", () => {
    const state = newCall();
    const esc = logComplaint(state.retailerId, state.callId, "wrong quantity last time");
    const db = getDb();
    const row = db.prepare(`SELECT * FROM complaints WHERE complaint_id = ?`).get(esc.complaintId);
    expect(row.retailer_id).toBe(state.retailerId);
    expect(row.details).toBe("wrong quantity last time");
    expect(row.context).toBeNull();
    expect(row.status).toBe("open");
  });

  it("logComplaint attaches recent conversation context when state.history is passed", () => {
    const state = newCall();
    state.history = [
      [
        { role: "user", content: "Pichli baar jo order bheja tha usme kuch items kam the" },
        { role: "assistant", content: "Mujhe iske baare mein aur batayein, kaunse items kam the?" },
      ],
    ];
    const esc = logComplaint(state.retailerId, state.callId, "Retailer says last order arrived short.", state);
    const db = getDb();
    const row = db.prepare(`SELECT * FROM complaints WHERE complaint_id = ?`).get(esc.complaintId);
    expect(row.context).toContain("Retailer: Pichli baar jo order bheja tha usme kuch items kam the");
    expect(row.context).toContain("Agent: Mujhe iske baare mein aur batayein");
    const escRow = db.prepare(`SELECT * FROM escalations WHERE escalation_id = ?`).get(esc.escalationId);
    expect(escRow.details).toContain("Recent conversation:");
  });
});

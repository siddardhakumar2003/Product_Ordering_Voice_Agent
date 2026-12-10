import { describe, it, expect } from "vitest";
import { runTool } from "../src/gateway/schema.js";
import { freshOrderState } from "../src/types.js";

// R001 (Sharma Traders) has Cross_Sell_Opportunity "Saffola Gold replenishment" -> P006/P007.
function verifiedCall() {
  const state = freshOrderState(`test-${Date.now()}`, "R001");
  state.identityVerified = true;
  return state;
}

describe("get_recommendation_candidates + offer_recommendations (CS14 — at most 3 per call, never repeated)", () => {
  it("get_recommendation_candidates returns the raw pool, unranked, without touching crossSellOffered", () => {
    const state = verifiedCall();
    const { orderState: next, result } = runTool("get_recommendation_candidates", state, {});
    expect(result.candidates.length).toBeGreaterThan(1);
    expect(next.crossSellOffered).toEqual([]);
  });

  it("offer_recommendations records an accepted pick in orderState.crossSellOffered", () => {
    const state = verifiedCall();
    const { orderState: next, result } = runTool("offer_recommendations", state, {
      picks: [{ skuId: "P006", pitchType: "cross_sell", reason: "replenishment due" }],
    });
    expect(result.accepted.map((a) => a.skuId)).toContain("P006");
    expect(next.crossSellOffered).toContain("P006");
  });

  it("does not offer the same SKU again on a second call within the same conversation", () => {
    const state = verifiedCall();
    const first = runTool("offer_recommendations", state, {
      picks: [{ skuId: "P006", pitchType: "cross_sell", reason: "replenishment due" }],
    });

    const second = runTool("offer_recommendations", first.orderState, {
      picks: [{ skuId: "P006", pitchType: "cross_sell", reason: "replenishment due" }],
    });
    expect(second.result.accepted).toEqual([]);
    expect(second.result.rejected[0]).toMatchObject({ skuId: "P006", why: "already_in_cart_or_already_offered" });
  });

  // Regression test: get_recommendation_candidates used to block outright after exactly one call,
  // which left no tool able to answer a retailer who, LATER in the same call, explicitly asked to
  // see something else/new/different (the mandatory pre-readback pitch had already used the only
  // attempt). The budget is now 2 — one for that mandatory attempt, one more for a genuine later ask
  // — still bounded, so a third call is blocked the same way the second used to be.
  it("get_recommendation_candidates allows a second attempt, but blocks a third, within the same call", () => {
    const state = verifiedCall();
    const first = runTool("get_recommendation_candidates", state, {});
    expect(first.result.blocked).toBeUndefined();
    expect(first.orderState.crossSellAttemptCount).toBe(1);

    const second = runTool("get_recommendation_candidates", first.orderState, {});
    expect(second.result.blocked).toBeUndefined();
    expect(second.orderState.crossSellAttemptCount).toBe(2);

    const third = runTool("get_recommendation_candidates", second.orderState, {});
    expect(third.result.blocked).toBe("cross_sell_already_attempted");
    expect(third.orderState.crossSellAttemptCount).toBe(2);
  });
});

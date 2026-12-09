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
});

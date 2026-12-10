import { describe, it, expect } from "vitest";
import { classifyTurn, hasComplaintKeyword, hasHumanRequestKeyword, hasDoNotCallKeyword, isAffirmative, isNegative } from "../src/orchestrator/router.js";
import { freshOrderState } from "../src/types.js";

function state(overrides = {}) {
  return { ...freshOrderState("call-1", "R001"), ...overrides };
}

describe("classifyTurn — small-tier whitelist", () => {
  it("routes the opening identity turn to small", () => {
    expect(classifyTurn(state({ turnCount: 0 }), "Hello, am I speaking with Sharma Traders?")).toBe("small");
  });

  it("routes a plain yes confirming an issued readback to small", () => {
    const s = state({ confirmationRequested: true });
    expect(classifyTurn(s, "Yes, please place the order")).toBe("small");
    expect(classifyTurn(s, "haan theek hai")).toBe("small");
  });

  it("routes a plain no to an issued readback to small", () => {
    expect(classifyTurn(state({ confirmationRequested: true }), "No, cancel that")).toBe("small");
  });

  it("routes greetings and closings to small", () => {
    expect(classifyTurn(state({ turnCount: 3 }), "Namaste!")).toBe("small");
    expect(classifyTurn(state({ turnCount: 3 }), "Thank you, bye")).toBe("small");
  });
});

describe("classifyTurn — hard escalation triggers (any one forces large)", () => {
  it("CS05: detected language mismatch", () => {
    expect(classifyTurn(state({ language: "hi" }), "I want to order", "en")).toBe("large");
  });

  it("CS06: complaint keyword", () => {
    expect(classifyTurn(state(), "Last time the order was wrong")).toBe("large");
  });

  it("CS08: discount request", () => {
    expect(classifyTurn(state(), "Can you give me a discount on this?")).toBe("large");
  });

  it("CS07/CS11: ambiguous quantity keyword", () => {
    expect(classifyTurn(state(), "Give me a dozen bottles")).toBe("large");
    expect(classifyTurn(state(), "ek box bhej do")).toBe("large");
  });

  it("CS09/CS19: decline signal", () => {
    expect(classifyTurn(state(), "Nahi chahiye abhi")).toBe("large");
  });

  it("CS10: human request keyword", () => {
    expect(classifyTurn(state(), "I want to talk to the manager")).toBe("large");
  });

  it("escalates when 2+ SKUs already in the order", () => {
    const s = state({ lines: [{ skuId: "P001" }, { skuId: "P002" }] });
    expect(classifyTurn(s, "add one more piece")).toBe("large");
  });

  it("escalates mid cross-sell decision (offered but not yet read back)", () => {
    const s = state({ crossSellOffered: ["P006"], confirmationRequested: false });
    expect(classifyTurn(s, "maybe")).toBe("large");
  });

  it("escalates after any tool error", () => {
    expect(classifyTurn(state({ consecutiveToolErrors: 1 }), "ok")).toBe("large");
  });

  it("escalates when a clarification is pending", () => {
    expect(classifyTurn(state({ pendingClarification: "unit" }), "ek box")).toBe("large");
  });
});

describe("classifyTurn — unrecognized shapes default to large, not small", () => {
  it("a mid-call factual question with no recognized pattern defaults to large", () => {
    expect(classifyTurn(state({ turnCount: 3 }), "What was my last order of Parachute?")).toBe("large");
  });
});

describe("keyword detectors", () => {
  it("hasComplaintKeyword", () => {
    expect(hasComplaintKeyword("galat quantity bheja tha")).toBe(true);
    expect(hasComplaintKeyword("sab theek hai")).toBe(false);
  });

  it("hasHumanRequestKeyword", () => {
    expect(hasHumanRequestKeyword("mujhe insaan se baat karni hai")).toBe(true);
  });

  it("hasDoNotCallKeyword", () => {
    expect(hasDoNotCallKeyword("please do not call again")).toBe(true);
    expect(hasDoNotCallKeyword("call me tomorrow")).toBe(false);
  });

  it("isAffirmative / isNegative", () => {
    expect(isAffirmative("haan ji theek hai")).toBe(true);
    expect(isNegative("nahi, cancel kar do")).toBe(true);
    expect(isAffirmative("nahi")).toBe(false);
  });

  // Devanagari-script forms: Sarvam STT returns native-script text for Hindi/Hinglish speech far
  // more often than romanized text in practice, so these have to match exactly as reliably as the
  // romanized phrases above — this was a real gap (identity/confirmation gates silently never
  // unlocking for a spoken "haan"/"theek hai" that came back as Devanagari instead of romanized).
  it("isAffirmative / isNegative recognize Devanagari-script Hindi, not just romanized", () => {
    expect(isAffirmative("हां")).toBe(true);
    expect(isAffirmative("हांजी")).toBe(true);
    expect(isAffirmative("जी हां")).toBe(true);
    expect(isAffirmative("बिल्कुल")).toBe(true);
    expect(isAffirmative("सही है")).toBe(true);
    expect(isAffirmative("ठीक")).toBe(true);
    expect(isAffirmative("अच्छा")).toBe(true);
    expect(isAffirmative("चलेगा")).toBe(true);
    expect(isAffirmative("कर दो")).toBe(true);
    expect(isAffirmative("जी")).toBe(true); // standalone, same as romanized "ji" alone
    expect(isNegative("मत करो")).toBe(true);
    expect(isNegative("नहीं")).toBe(true);
  });
});

import { describe, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { startCall, handleTurn, endCall } from "../src/orchestrator/turnLoop.js";
import { getSession } from "../src/orchestrator/state.js";
import { getDb } from "../src/db.js";

// Exercises only the deterministic pre-check short-circuits — no network/LLM call,
// so this runs without a Groq/Gemini API key. The model-routed path is exercised
// separately via scripts/run-scenario.js once API keys are configured.

function newCallId() {
  return `call-${randomUUID()}`;
}

describe("startCall", () => {
  it("resolves the retailer's distributor and language", () => {
    const callId = newCallId();
    const { orderState, retailerProfile } = startCall(callId, "R001");
    expect(orderState.distributorId).toBe("D001");
    expect(orderState.language).toBe("hi"); // R001's preferred_language is Hindi
    expect(retailerProfile.retailerId).toBe("R001");
    endCall(callId);
  });
});

describe("handleTurn — deterministic short-circuits (no model call)", () => {
  it("CS16: a do-not-call request sets the flag and ends the call without routing to a model", async () => {
    const callId = newCallId();
    startCall(callId, "R002");
    const result = await handleTurn(callId, "please do not call again");
    expect(result.shortCircuit).toBe("do_not_call");

    const db = getDb();
    const row = db.prepare(`SELECT do_not_call_flag FROM retailer_preferences WHERE retailer_id = ?`).get("R002");
    expect(row.do_not_call_flag).toBe(1);
    endCall(callId);
  });

  it("CS10: a human request escalates immediately without routing to a model", async () => {
    const callId = newCallId();
    startCall(callId, "R003");
    const result = await handleTurn(callId, "I want to speak to your manager");
    expect(result.shortCircuit).toBe("escalate_to_human");

    const db = getDb();
    const row = db.prepare(`SELECT * FROM escalations WHERE call_id = ?`).get(callId);
    expect(row.reason).toBe("human_request");
    endCall(callId);
  });

  it("forces escalation after 2 consecutive tool errors, without routing to a model", async () => {
    const callId = newCallId();
    const { orderState } = startCall(callId, "R004");
    orderState.consecutiveToolErrors = 2;

    const result = await handleTurn(callId, "ok let's continue");
    expect(result.shortCircuit).toBe("escalate_to_human");

    const db = getDb();
    const row = db.prepare(`SELECT * FROM escalations WHERE call_id = ? AND reason = 'repeated_tool_errors'`).get(callId);
    expect(row).toBeTruthy();
    endCall(callId);
  });

  it("CS15: the identity gate still catches a late affirmative, not just the retailer's very first reply", async () => {
    // Regression test for a real bug: isAffirmative used to only be checked at turnIndex === 1,
    // so a retailer whose first reply wasn't a plain "yes" (e.g. a question) could never have
    // identityVerified become true for the rest of the call, no matter what they said afterward.
    const callId = newCallId();
    startCall(callId, "R006");

    // Turn 1: not affirmative — identityVerified must stay false (this part always worked).
    try {
      await handleTurn(callId, "what all do you have?");
    } catch {
      // Tolerated: this turn falls through to the model, which needs a live API key.
    }
    expect(getSession(callId).identityVerified).toBe(false);

    // Turn 2: a plain "yes" — this is exactly the turn the old turnIndex === 1 restriction missed.
    try {
      await handleTurn(callId, "haan");
    } catch {
      // Tolerated for the same reason as above.
    }
    expect(getSession(callId).identityVerified).toBe(true);

    endCall(callId);
  }, 20000);

  it("logs a complaint deterministically even before any model call (defense in depth)", async () => {
    // With a real API key configured, this falls through to a genuine live LLM call (the
    // deterministic log happens first regardless) — vitest's 5s default can be shorter than a
    // real network round trip plus provider fallback/retry, especially under rate-limit pressure.
    const callId = newCallId();
    startCall(callId, "R005");
    // This also contains a decline-ish word, but the DNC/human short-circuits above take priority
    // only over their own keywords; a plain complaint without those keywords still reaches the
    // logComplaint() defense-in-depth call before falling through to tier routing.
    const db = getDb();
    const before = db.prepare(`SELECT COUNT(*) AS n FROM escalations WHERE call_id = ? AND reason = 'complaint'`).get(callId).n;
    try {
      await handleTurn(callId, "Pichli baar order galat tha");
    } catch {
      // Expected without an API key configured — the complaint log happens before the model call.
    }
    const after = db.prepare(`SELECT COUNT(*) AS n FROM escalations WHERE call_id = ? AND reason = 'complaint'`).get(callId).n;
    // >= rather than ===: with a real API key configured, the model may ALSO call log_complaint
    // itself on top of the deterministic prefilter (correct behavior on its part) — this test is
    // only asserting the deterministic one happens regardless, not bounding what the model does.
    expect(after).toBeGreaterThanOrEqual(before + 1);
    endCall(callId);
  }, 20000);
});

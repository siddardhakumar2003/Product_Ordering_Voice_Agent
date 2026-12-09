import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { randomUUID } from "node:crypto";
import { runTurn } from "../src/orchestrator/llmClient.js";
import { startCall } from "../src/orchestrator/turnLoop.js";
import { getDb } from "../src/db.js";

// Mocks global.fetch so these never hit a real provider — deliberate, given how
// tightly both Groq and Gemini free-tier quotas were drained during live testing
// this session. Verifies the fix: both forcedEscalation branches in runTurn() now
// write an actual escalations row, not just end the call silently.
//
// Uses startCall() rather than a bare freshOrderState() — escalations.call_id is
// a foreign key into calls, which only startCall() actually inserts.

function newState() {
  const callId = `call-${randomUUID()}`;
  const { orderState } = startCall(callId, "R001");
  orderState.identityVerified = true;
  return orderState;
}

const BASE_MESSAGES = [
  { role: "system", content: "test" },
  { role: "user", content: "hi" },
];

describe("runTurn forced-escalation branches", () => {
  let originalFetch;
  beforeEach(() => {
    originalFetch = global.fetch;
  });
  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("provider_failure: both providers failing writes an escalations row", async () => {
    global.fetch = vi.fn().mockResolvedValue({ ok: false, status: 500, text: async () => "boom" });
    const state = newState();
    const db = getDb();
    const before = db.prepare(`SELECT COUNT(*) AS n FROM escalations WHERE call_id = ?`).get(state.callId).n;

    const result = await runTurn("small", state, BASE_MESSAGES);

    expect(result.forcedEscalation).toBe(true);
    const row = db
      .prepare(`SELECT * FROM escalations WHERE call_id = ? AND reason = 'provider_failure'`)
      .get(state.callId);
    expect(row).toBeTruthy();
    expect(row.retailer_id).toBe("R001");

    const after = db.prepare(`SELECT COUNT(*) AS n FROM escalations WHERE call_id = ?`).get(state.callId).n;
    expect(after).toBe(before + 1);
  });

  it("tool_budget_exceeded: exhausting the round-trip budget (on a non-dedupable tool) writes an escalations row", async () => {
    // upsert_order_line isn't in DEDUPABLE_TOOLS, so repeating it never trips the duplicate-note
    // safety valve below — this is what still genuinely exhausts the round budget.
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        choices: [
          {
            message: {
              role: "assistant",
              tool_calls: [
                { id: "call_1", type: "function", function: { name: "upsert_order_line", arguments: JSON.stringify({ skuId: "P001", quantityUnits: 1, sellingUnit: "piece" }) } },
              ],
            },
          },
        ],
      }),
    });
    const state = newState();
    const db = getDb();
    const before = db.prepare(`SELECT COUNT(*) AS n FROM escalations WHERE call_id = ?`).get(state.callId).n;

    const result = await runTurn("small", state, BASE_MESSAGES);

    expect(result.forcedEscalation).toBe(true);
    const row = db
      .prepare(`SELECT * FROM escalations WHERE call_id = ? AND reason = 'tool_budget_exceeded'`)
      .get(state.callId);
    expect(row).toBeTruthy();
    expect(row.details).toContain("upsert_order_line");

    const after = db.prepare(`SELECT COUNT(*) AS n FROM escalations WHERE call_id = ?`).get(state.callId).n;
    expect(after).toBe(before + 1);
  });

  it("repeating the same dedupable tool call past DUPLICATE_NOTE_LIMIT forces an early clarifying reply instead of a full escalation", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        choices: [
          {
            message: {
              role: "assistant",
              tool_calls: [
                { id: "call_1", type: "function", function: { name: "find_products", arguments: JSON.stringify({ query: "parachute" }) } },
              ],
            },
          },
        ],
      }),
    });
    const state = newState();
    const db = getDb();
    const before = db.prepare(`SELECT COUNT(*) AS n FROM escalations WHERE call_id = ?`).get(state.callId).n;

    const result = await runTurn("small", state, BASE_MESSAGES);

    expect(result.forcedEscalation).toBe(false);
    expect(result.replyText).toBeTruthy();
    expect(result.orderState.pendingClarification).toBe("sku");

    // Didn't reach the round budget, so no escalations row for this call.
    const after = db.prepare(`SELECT COUNT(*) AS n FROM escalations WHERE call_id = ?`).get(state.callId).n;
    expect(after).toBe(before);
  });
});

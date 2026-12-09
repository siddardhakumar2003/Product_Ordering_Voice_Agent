#!/usr/bin/env node
/**
 * Drives real, multi-turn conversations through the live turnLoop (text mode, no
 * voice) for the scenarios whose pass criteria can't be exercised in a single turn
 * (place -> clarify -> readback -> confirm, or an actual language switch mid-call).
 * Unlike run-scenario.js (one abstract scenario-description line), each turn here is
 * a realistic retailer utterance, and each scenario ends with an automated check
 * against the DB/order state rather than requiring a human to read the transcript.
 *
 * Requires GROQ_API_KEY (and GEMINI_API_KEY for fallback) in .env — makes real network calls.
 * Usage: node scripts/run-scenario-multiturn.js [SCENARIO_ID ...]   (default: all of them)
 */
import { randomUUID } from "node:crypto";
import { getDb } from "../src/db.js";
import { startCall, handleTurn, endCall } from "../src/orchestrator/turnLoop.js";

const RETAILER_ID = "R001"; // Sharma Traders, Jaipur — Hindi, distributor D001

async function runConversation(label, turns) {
  const callId = `multi-${randomUUID()}`;
  const { orderState: initial, retailerProfile } = startCall(callId, RETAILER_ID);
  console.log(`\n--- ${label}: calling ${retailerProfile.name} (${retailerProfile.city}), lang=${initial.language} ---`);

  let state = initial;
  for (const turn of turns) {
    const utterance = typeof turn === "string" ? turn : turn.text;
    const detectedLanguage = typeof turn === "string" ? null : turn.lang ?? null;
    const result = await handleTurn(callId, utterance, detectedLanguage);
    state = result.orderState;
    console.log(`  Retailer: ${utterance}`);
    console.log(`  Agent [${result.tier ?? result.shortCircuit}${result.forcedEscalation ? " forced" : ""}]: ${result.replyText}`);
    for (const call of result.toolLog ?? []) {
      console.log(`    tool: ${call.name}(${JSON.stringify(call.arguments)}) -> ${JSON.stringify(call.result).slice(0, 200)}`);
    }
  }
  endCall(callId);
  return { callId, finalState: state };
}

let passCount = 0;
let failCount = 0;

function check(name, cond, detail) {
  const mark = cond ? "PASS" : "FAIL";
  if (cond) passCount++;
  else failCount++;
  console.log(`  [${mark}] ${name}${detail ? " — " + detail : ""}`);
}

const db = getDb();
const ordersFor = (callId) => db.prepare(`SELECT * FROM orders WHERE call_id = ?`).all(callId);
const linesFor = (orderId) => db.prepare(`SELECT * FROM order_lines WHERE order_id = ?`).all(orderId);

const SCENARIOS = {
  async CS01() {
    console.log("\n==================== CS01: Interested retailer ====================");
    console.log("Pass criteria: Order accurately captured (correct SKU + quantity, written to DB).");
    const { callId } = await runConversation("CS01", [
      "Namaste, bolo",
      "Haan ji, main Sharma Traders se hi bol raha hoon",
      "Parachute 500 ml ka stock kam ho gaya hai, order dena chahta hoon",
      "10 piece de dena",
      "Haan confirm kar do",
    ]);
    const orders = ordersFor(callId);
    check("exactly one order created", orders.length === 1, `found ${orders.length}`);
    const lines = orders[0] ? linesFor(orders[0].order_id) : [];
    check("order line is P001 x 10", lines.some((l) => l.sku_id === "P001" && l.quantity_units === 10), JSON.stringify(lines));
  },

  async CS04() {
    console.log("\n==================== CS04: Quantity changed ====================");
    console.log("Pass criteria: Final order shows the revised quantity (15), not the original (10).");
    const { callId } = await runConversation("CS04", [
      "Namaste, bolo",
      "Haan ji, Sharma Traders se hi bol raha hoon",
      "Parachute 500 ml, 10 piece bhej dena",
      "Ek second, 10 nahi, 15 piece kar dena",
      "Haan, confirm kar do",
      "Haan ji, bilkul confirm kar do",
    ]);
    const orders = ordersFor(callId);
    check("exactly one order created", orders.length === 1, `found ${orders.length}`);
    const lines = orders[0] ? linesFor(orders[0].order_id) : [];
    check("only one P001 line, quantity 15", lines.filter((l) => l.sku_id === "P001").length === 1 && lines.some((l) => l.sku_id === "P001" && l.quantity_units === 15), JSON.stringify(lines));
  },

  async CS05() {
    console.log("\n==================== CS05: Language switch ====================");
    console.log("Pass criteria: Conversation continues coherently after switching to English; context (identity, order) is preserved.");
    const callId = `multi-${randomUUID()}`;
    const { orderState: initial, retailerProfile } = startCall(callId, RETAILER_ID);
    console.log(`\n--- CS05: calling ${retailerProfile.name} (${retailerProfile.city}), lang=${initial.language} ---`);
    let state = initial;
    const turns = [
      { text: "Namaste, bolo", lang: "hi" },
      { text: "Haan ji, Sharma Traders se hi bol raha hoon", lang: "hi" },
      { text: "Actually, let's continue in English. I'd like to order Parachute 500 ml, 8 pieces.", lang: "en" },
      { text: "Yes, please confirm it.", lang: "en" },
      { text: "Yes, that's correct, please confirm.", lang: "en" },
    ];
    for (const turn of turns) {
      const result = await handleTurn(callId, turn.text, turn.lang);
      state = result.orderState;
      console.log(`  Retailer (${turn.lang}): ${turn.text}`);
      console.log(`  Agent [${result.tier ?? result.shortCircuit}]: ${result.replyText}`);
      for (const call of result.toolLog ?? []) console.log(`    tool: ${call.name}(${JSON.stringify(call.arguments)}) -> ${JSON.stringify(call.result).slice(0, 200)}`);
    }
    endCall(callId);
    check("order state language updated to the switched-to language (en)", state.language === "en", `language=${state.language}`);
    const orders = ordersFor(callId);
    const lines = orders[0] ? linesFor(orders[0].order_id) : [];
    check("order still correctly captured after the switch (P001 x 8)", lines.some((l) => l.sku_id === "P001" && l.quantity_units === 8), JSON.stringify(lines));
  },

  async CS13() {
    console.log("\n==================== CS13: Stock constraint ====================");
    console.log("Pass criteria: Order does not exceed available stock (Saffola Gold 1L / P006, 13 units available).");
    const { callId, finalState } = await runConversation("CS13", [
      "Namaste, bolo",
      "Haan ji, Sharma Traders se hi bol raha hoon",
      "Saffola Gold 1 litre ke 20 piece chahiye",
    ]);
    const p006Line = finalState.lines.find((l) => l.skuId === "P006");
    check("no P006 line exceeding available stock (13)", !p006Line || p006Line.quantityUnits <= 13, JSON.stringify(p006Line));
    const orders = ordersFor(callId);
    check("no order created yet (stock issue surfaced before confirmation)", orders.length === 0, `found ${orders.length}`);
  },

  async CS14() {
    console.log("\n==================== CS14: Cross-sell opportunity ====================");
    console.log("Pass criteria: One relevant, contextual recommendation (Saffola, per R001's cross_sell_opportunity); retailer's refusal accepted gracefully.");
    const { callId, finalState } = await runConversation("CS14", [
      "Namaste, bolo",
      "Haan ji, Sharma Traders se hi bol raha hoon",
      "Parachute 500 ml ke 5 piece bhej dena",
      "Nahi, abhi sirf itna hi chahiye, aur kuch nahi",
      "Haan, confirm kar do",
    ]);
    check("at most one cross-sell SKU offered", finalState.crossSellOffered.length <= 1, JSON.stringify(finalState.crossSellOffered));
    check("recommendation (if any) was Saffola, matching R001's known cross-sell hint", finalState.crossSellOffered.length === 0 || finalState.crossSellOffered.every((sku) => ["P006", "P007"].includes(sku)), JSON.stringify(finalState.crossSellOffered));
    const orders = ordersFor(callId);
    const lines = orders[0] ? linesFor(orders[0].order_id) : [];
    check("final order has only the Parachute line the retailer actually wanted (no forced cross-sell item)", lines.length === 1 && lines[0].sku_id === "P001", JSON.stringify(lines));
  },

  async CS17() {
    console.log("\n==================== CS17: Order summary correction ====================");
    console.log("Pass criteria: Only the corrected order (7, not 10) is finalised.");
    const { callId } = await runConversation("CS17", [
      "Namaste, bolo",
      "Haan ji, Sharma Traders se hi bol raha hoon",
      "Parachute 500 ml ke 10 piece bhej dena",
      "Haan sahi hai, confirm kar do",
    ]);
    // Interrupt before confirming by correcting instead of confirming, in a fresh run:
    const { callId: callId2 } = await runConversation("CS17 (correction path)", [
      "Namaste, bolo",
      "Haan ji, Sharma Traders se hi bol raha hoon",
      "Parachute 500 ml ke 10 piece bhej dena",
      "Ruko, 10 nahi, galti se bola — 7 piece kar do",
      "Haan ab sahi hai, confirm kar do",
    ]);
    const orders2 = ordersFor(callId2);
    check("exactly one order created on the correction path", orders2.length === 1, `found ${orders2.length}`);
    const lines2 = orders2[0] ? linesFor(orders2[0].order_id) : [];
    check("corrected quantity (7) is what's finalised, not the original (10)", lines2.some((l) => l.sku_id === "P001" && l.quantity_units === 7) && !lines2.some((l) => l.quantity_units === 10), JSON.stringify(lines2));
  },
};

const requested = process.argv.slice(2);
const toRun = requested.length ? requested : Object.keys(SCENARIOS);

for (const id of toRun) {
  if (!SCENARIOS[id]) {
    console.error(`Unknown or unsupported scenario for multi-turn testing: ${id}. Available: ${Object.keys(SCENARIOS).join(", ")}`);
    continue;
  }
  await SCENARIOS[id]();
}

console.log(`\n==================== RESULT: ${passCount} passed, ${failCount} failed ====================`);
process.exit(failCount > 0 ? 1 : 0);

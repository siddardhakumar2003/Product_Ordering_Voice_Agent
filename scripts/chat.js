#!/usr/bin/env node
/**
 * Interactive text-chat REPL against the real orchestrator — text mode, no
 * voice, no browser. The fastest way to manually test a conversation turn by
 * turn; the web UI's text-box fallback (web/src/components/CallControls.jsx)
 * hits the exact same handleTurn() path over a WebSocket, this just skips the
 * server/browser entirely.
 *
 * Requires GROQ_API_KEY (and ideally GEMINI_API_KEY for fallback) in .env —
 * this makes real network calls, same as run-scenario.js / run-scenario-multiturn.js.
 *
 * Usage: node scripts/chat.js [retailerId]
 *   (no retailerId -> lists a few retailers and asks you to pick one)
 */
import { createInterface } from "node:readline/promises";
import { randomUUID } from "node:crypto";
import { getDb } from "../src/db.js";
import { startCall, handleTurn, endCall } from "../src/orchestrator/turnLoop.js";

const rl = createInterface({ input: process.stdin, output: process.stdout });
const db = getDb();

function money(n) {
  return `Rs.${Number(n ?? 0).toLocaleString("en-IN")}`;
}

function printOrderState(state) {
  if (!state.lines.length) return;
  console.log("  --- cart ---");
  for (const line of state.lines) {
    console.log(
      `  ${line.quantityUnits} ${line.sellingUnit} x ${line.productName} (${line.skuId}) @ ${money(line.unitPriceInr)} = ${money(line.lineValueInr)} [${line.status}]`
    );
  }
  const flag = state.confirmed ? " (confirmed)" : state.confirmationRequested ? " (awaiting confirmation)" : "";
  console.log(`  total: ${money(state.orderValueInr)}${flag}`);
}

async function pickRetailer(argRetailerId) {
  if (argRetailerId) {
    const row = db.prepare(`SELECT * FROM retailers WHERE retailer_id = ?`).get(argRetailerId.toUpperCase());
    if (!row) {
      console.error(`Unknown retailer: ${argRetailerId}`);
      process.exit(1);
    }
    return row;
  }
  const sample = db.prepare(`SELECT retailer_id, name, city, preferred_language FROM retailers ORDER BY retailer_id LIMIT 10`).all();
  console.log("Pick a retailer (or pass one next time: node scripts/chat.js R001):\n");
  for (const r of sample) console.log(`  ${r.retailer_id} — ${r.name} (${r.city}), prefers ${r.preferred_language}`);
  const answer = (await rl.question("\nretailer_id: ")).trim().toUpperCase();
  const row = db.prepare(`SELECT * FROM retailers WHERE retailer_id = ?`).get(answer);
  if (!row) {
    console.error(`Unknown retailer: ${answer}`);
    process.exit(1);
  }
  return row;
}

const retailer = await pickRetailer(process.argv[2]);
const callId = `chat-${randomUUID()}`;
const { orderState, retailerProfile } = startCall(callId, retailer.retailer_id);

process.on("SIGINT", () => {
  console.log("\n\n(interrupted — ending call)");
  try {
    endCall(callId, "disconnected");
  } catch {
    // session may already be gone
  }
  rl.close();
  process.exit(0);
});

console.log(
  `\nCalling ${retailerProfile.name} (${retailerProfile.city}, ${retailerProfile.state}) — preferred language: ${retailerProfile.preferredLanguage}`
);
console.log(`Type as the retailer. Start with a greeting (e.g. "Hello") to get the agent's opening line.`);
console.log(`Commands: /state to reprint the cart, /quit (or Ctrl+C) to end the call.\n`);

let state = orderState;

while (true) {
  const line = (await rl.question("You: ")).trim();
  if (!line) continue;
  if (line === "/quit" || line === "/exit") break;
  if (line === "/state") {
    printOrderState(state);
    continue;
  }

  const result = await handleTurn(callId, line);
  state = result.orderState;

  const tag = `${result.tier ?? result.shortCircuit}${result.forcedEscalation ? ", forced escalation" : ""}`;
  console.log(`Agent [${tag}]: ${result.replyText}`);
  if (result.toolLog?.length) {
    for (const call of result.toolLog) {
      console.log(`  · ${call.name}(${JSON.stringify(call.arguments)}) -> ${JSON.stringify(call.result)}`);
    }
  }
  printOrderState(state);

  if (result.forcedEscalation || result.shortCircuit === "do_not_call" || result.shortCircuit === "escalate_to_human") {
    console.log("\n(call ended by the agent)");
    break;
  }
}

endCall(callId, "ended_by_user");
rl.close();
console.log("\nCall ended.");
process.exit(0);

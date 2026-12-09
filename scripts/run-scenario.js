#!/usr/bin/env node
/**
 * Feeds one Call_Scenarios row through the real turnLoop (text mode, no voice) for
 * fast manual iteration. Requires GROQ_API_KEY (and optionally GEMINI_API_KEY for
 * fallback) in .env — this is the only script in the repo that makes network calls.
 *
 * Usage: node scripts/run-scenario.js <SCENARIO_ID> [retailerId]
 */
import { randomUUID } from "node:crypto";
import { getDb } from "../src/db.js";
import { startCall, handleTurn, endCall } from "../src/orchestrator/turnLoop.js";
import { getSession, setSession } from "../src/orchestrator/state.js";

const scenarioId = process.argv[2];
if (!scenarioId) {
  console.error("Usage: node scripts/run-scenario.js <SCENARIO_ID> [retailerId]");
  process.exit(1);
}

const db = getDb();
const scenario = db.prepare(`SELECT * FROM call_scenarios WHERE scenario_id = ?`).get(scenarioId);
if (!scenario) {
  console.error(`Unknown scenario: ${scenarioId}`);
  const all = db.prepare(`SELECT scenario_id, scenario_name FROM call_scenarios ORDER BY scenario_id`).all();
  console.error("Known scenarios:\n" + all.map((s) => `  ${s.scenario_id} — ${s.scenario_name}`).join("\n"));
  process.exit(1);
}

const retailerId = process.argv[3] ?? db.prepare(`SELECT retailer_id FROM retailers LIMIT 1`).get().retailer_id;

console.log(`Scenario ${scenario.scenario_id}: ${scenario.scenario_name}`);
console.log(`Setup/statement: ${scenario.retailer_statement_or_setup}`);
console.log(`Expected behaviour: ${scenario.expected_agent_behaviour}`);
console.log(`Pass criteria: ${scenario.pass_criteria}`);
console.log("---");

const callId = `scenario-${randomUUID()}`;
const { retailerProfile } = startCall(callId, retailerId);
console.log(`Retailer: ${retailerProfile.name} (${retailerProfile.city}), preferred language: ${retailerProfile.preferredLanguage}`);

// Identity verification is its own conversational flow (see turnLoop's CS15 gate) and isn't what
// any given scenario is testing — assume it already happened so this script can go straight to
// the behaviour under test.
const state = getSession(callId);
state.identityVerified = true;
setSession(callId, state);

const result = await handleTurn(callId, scenario.retailer_statement_or_setup);

console.log(`\nRetailer: ${scenario.retailer_statement_or_setup}`);
console.log(`Agent: ${result.replyText}`);
console.log(`Tier/path: ${result.tier ?? result.shortCircuit}${result.forcedEscalation ? " (forced escalation)" : ""}`);
if (result.toolLog?.length) {
  console.log("Tool calls:");
  for (const call of result.toolLog) {
    console.log(`  ${call.name}(${JSON.stringify(call.arguments)}) -> ${JSON.stringify(call.result)}`);
  }
}

endCall(callId);

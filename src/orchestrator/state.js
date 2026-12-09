/**
 * Per-call OrderState lives here, process-local, keyed by callId — never
 * re-derived from chat history each turn (see plan Section 10: trivially
 * externalizable to Redis later since this is the only per-call mutable state).
 */
import { freshOrderState } from "../types.js";

const sessions = new Map();

export function createSession(callId, retailerId) {
  const state = freshOrderState(callId, retailerId);
  sessions.set(callId, state);
  return state;
}

export function getSession(callId) {
  return sessions.get(callId) ?? null;
}

export function setSession(callId, state) {
  sessions.set(callId, state);
  return state;
}

export function endSession(callId) {
  sessions.delete(callId);
}

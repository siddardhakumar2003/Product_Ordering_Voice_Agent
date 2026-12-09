/**
 * Shared message-shape helpers for the /ws/call protocol. Mirrors
 * src/voice/wsHandler.js on the backend — this file is the single source of
 * truth for what a client may send; the backend's message `type` switch is
 * the source of truth for what it accepts.
 */

export const startCallMessage = (retailerId) => ({ type: "start_call", retailerId });
export const textTurnMessage = (text, detectedLanguage = null) => ({ type: "text_turn", text, detectedLanguage });
export const endCallMessage = () => ({ type: "end_call" });

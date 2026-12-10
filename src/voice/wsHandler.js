/**
 * Fastify websocket route /ws/call. JSON control messages (start_call,
 * text_turn, end_call) and binary audio frames share one connection and one
 * underlying turn — the text-turn path exists both as the original M3
 * fast-iteration/demo-safety-net path and as what the voice path reduces to
 * once STT has produced text.
 *
 * Binary frame contract: one complete utterance per frame, raw PCM16LE mono
 * 16 kHz (VAD on the browser side already finds the utterance boundary).
 */
import { randomUUID } from "node:crypto";
import { startCall, handleTurn, endCall } from "../orchestrator/turnLoop.js";
import { pcm16ToWav, splitIntoSentences } from "./audioUtils.js";
import { transcribeWithFallback, synthesizeWithFallback } from "./speech.js";
import { toSarvamLanguageCode, fromSarvamLanguageCode } from "./languageCodes.js";

// None of these end the call by themselves anymore — a do-not-call flag, a human-escalation
// record, or a forced-escalation (provider down / stuck tool loop) are all business-logic side
// effects (already written to the DB by turnLoop.js/llmClient.js before this ever runs), not the
// retailer saying they're done talking. The connection only actually closes on an explicit
// end_call message or the socket itself disconnecting — right up until then the retailer can keep
// asking questions, same as any other turn. These reasons still reach the frontend as a "notice"
// so it can show the EscalationBanner without disabling the call.
const NOTICE_SHORT_CIRCUITS = new Set(["do_not_call", "escalate_to_human"]);

export function registerCallWs(app) {
  app.get("/ws/call", { websocket: true }, (socket, req) => {
    let callId = null;
    // handleTurn reads the session via getSession(callId), mutates a local copy through the turn,
    // then writes it back via setSession at the end — so two turns for the SAME call running
    // concurrently (the second starting before the first's setSession has happened) race: whichever
    // finishes last wins, silently discarding whatever the other one added to the cart. A single
    // WS 'message' listener being `async` does NOT serialize this on its own — Node fires the next
    // 'message' event as soon as a frame arrives, whether or not the previous handler's promise has
    // resolved. Text turns rarely trigger this (a human waits for the reply before typing again),
    // but voice can: the browser's VAD can emit two utterance segments close together (e.g. a short
    // mid-sentence pause it reads as end-of-speech), sending two binary frames before the first's
    // STT+LLM round trip finishes. This queue forces every turn for this connection to run strictly
    // one at a time, in arrival order, regardless of source.
    let turnQueue = Promise.resolve();

    const send = (payload) => socket.send(JSON.stringify(payload));
    const sendAudio = (buffer) => socket.send(buffer, { binary: true });

    /** Chains `task` onto the per-connection turn queue so it never overlaps a turn already in
     * flight; errors are reported the same way the old per-message try/catch did, and don't break
     * the chain for turns queued after it. */
    function enqueueTurn(task) {
      turnQueue = turnQueue.then(task, task).catch((err) => {
        req.log.error(err);
        send({ type: "error", message: err.message });
      });
      return turnQueue;
    }

    /** Shared by the text-turn path and the voice path once STT has produced text. */
    async function runTurnAndRespond(retailerText, detectedLanguage, { speak = false, sttMs } = {}) {
      const llmStart = Date.now();
      const result = await handleTurn(callId, retailerText, detectedLanguage);
      const llmMs = Date.now() - llmStart;

      send({ type: "transcript", role: "retailer", text: retailerText });
      send({ type: "transcript", role: "agent", text: result.replyText, tier: result.tier ?? result.shortCircuit });
      send({ type: "order_state", orderState: result.orderState });

      let ttsMs;
      if (speak) {
        const ttsStart = Date.now();
        const ttsLanguage = toSarvamLanguageCode(result.orderState.language);
        for (const sentence of splitIntoSentences(result.replyText)) {
          const audio = await synthesizeWithFallback(sentence, { languageCode: ttsLanguage });
          if (audio) sendAudio(audio.audioBuffer);
        }
        ttsMs = Date.now() - ttsStart;
      }

      send({ type: "latency", totalMs: (sttMs ?? 0) + llmMs + (ttsMs ?? 0), sttMs, llmMs, ttsMs });

      if (result.forcedEscalation || NOTICE_SHORT_CIRCUITS.has(result.shortCircuit)) {
        send({ type: "notice", reason: result.forcedEscalation ? "forced_escalation" : result.shortCircuit });
      }
    }

    async function handleAudioFrame(pcmBuffer) {
      if (!callId) {
        send({ type: "error", message: "call_not_started" });
        return;
      }

      const wavBuffer = pcm16ToWav(pcmBuffer);
      const sttStart = Date.now();
      const { text, languageCode } = await transcribeWithFallback(wavBuffer, { languageCode: "unknown" });
      const sttMs = Date.now() - sttStart;

      if (!text.trim()) {
        send({ type: "error", message: "empty_transcript" });
        return;
      }

      await runTurnAndRespond(text, fromSarvamLanguageCode(languageCode), { speak: true, sttMs });
    }

    socket.on("message", (raw, isBinary) => {
      if (isBinary) {
        // Queued, not awaited directly: see turnQueue above — this is what stops a second VAD
        // segment arriving mid-turn from racing handleTurn against itself for the same call.
        enqueueTurn(() => handleAudioFrame(raw));
        return;
      }

      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        send({ type: "error", message: "invalid_json" });
        return;
      }

      try {
        if (msg.type === "start_call") {
          callId = `call-${randomUUID()}`;
          const { orderState, retailerProfile } = startCall(callId, msg.retailerId);
          send({ type: "call_started", callId, orderState, retailerProfile });
          return;
        }

        if (!callId) {
          send({ type: "error", message: "call_not_started" });
          return;
        }

        if (msg.type === "text_turn") {
          // Same queue as the voice path — a rapid double-send from the text box (or a text turn
          // typed while a queued voice turn is still processing) gets the same protection.
          enqueueTurn(() => runTurnAndRespond(msg.text, msg.detectedLanguage ?? null, { speak: false }));
          return;
        }

        if (msg.type === "end_call") {
          const endedCallId = callId;
          callId = null;
          endCall(endedCallId, "ended_by_user");
          send({ type: "call_ended", reason: "ended_by_user" });
          return;
        }

        send({ type: "error", message: `unknown_message_type:${msg.type}` });
      } catch (err) {
        req.log.error(err);
        send({ type: "error", message: err.message });
      }
    });

    socket.on("close", () => {
      if (callId) endCall(callId, "disconnected");
    });
  });
}

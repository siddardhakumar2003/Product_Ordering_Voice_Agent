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

    const send = (payload) => socket.send(JSON.stringify(payload));
    const sendAudio = (buffer) => socket.send(buffer, { binary: true });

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

    socket.on("message", async (raw, isBinary) => {
      if (isBinary) {
        try {
          await handleAudioFrame(raw);
        } catch (err) {
          req.log.error(err);
          send({ type: "error", message: err.message });
        }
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
          await runTurnAndRespond(msg.text, msg.detectedLanguage ?? null, { speak: false });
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

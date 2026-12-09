/**
 * Single entry point wsHandler.js calls for STT/TTS — tries Sarvam first,
 * falls back automatically on any failure, mirroring the Groq/Gemini LLM
 * fallback pattern in orchestrator/llmClient.js.
 */
import * as sttSarvam from "./sttSarvam.js";
import * as sttWhisper from "./sttWhisper.js";
import * as ttsSarvam from "./ttsSarvam.js";
import * as ttsFallback from "./ttsFallback.js";

export async function transcribeWithFallback(wavBuffer, opts) {
  try {
    return await sttSarvam.transcribe(wavBuffer, opts);
  } catch (err) {
    console.error("[speech] Sarvam STT failed, falling back to Groq Whisper:", err.message);
    return await sttWhisper.transcribe(wavBuffer, opts);
  }
}

/** Returns null if no audio could be produced (unsupported language, or both providers failed) — never throws. */
export async function synthesizeWithFallback(text, opts) {
  try {
    const result = await ttsSarvam.synthesize(text, opts);
    if (result) return result;
  } catch (err) {
    console.error("[speech] Sarvam TTS failed, falling back to text-only:", err.message);
  }
  return await ttsFallback.synthesize(text, opts);
}

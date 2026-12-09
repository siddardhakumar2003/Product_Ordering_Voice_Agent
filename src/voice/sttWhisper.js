/**
 * SpeechToText fallback: Groq's hosted whisper-large-v3 (OpenAI-compatible
 * /audio/transcriptions endpoint). Chosen over a separate OpenAI key because
 * it's free-tier and reuses the Groq key already configured for the LLM —
 * no new provider/credential to set up just for a rarely-used fallback.
 */
import { config } from "../config.js";

const ENDPOINT = "https://api.groq.com/openai/v1/audio/transcriptions";

/**
 * @param {Buffer} wavBuffer - a complete WAV-encoded utterance
 * @returns {Promise<{text: string, languageCode: string|null}>}
 */
export async function transcribe(wavBuffer) {
  const form = new FormData();
  form.append("file", new Blob([wavBuffer], { type: "audio/wav" }), "audio.wav");
  form.append("model", "whisper-large-v3");

  const resp = await fetch(ENDPOINT, {
    method: "POST",
    headers: { Authorization: `Bearer ${config.groq.apiKey}` },
    body: form,
  });

  if (!resp.ok) {
    const bodyText = await resp.text().catch(() => "");
    const err = new Error(`Groq Whisper STT failed (${resp.status}): ${bodyText}`);
    err.status = resp.status;
    throw err;
  }

  const data = await resp.json();
  // The plain transcriptions endpoint doesn't return a detected-language field;
  // the caller falls back to the call's existing orderState.language.
  return { text: data.text ?? "", languageCode: null };
}

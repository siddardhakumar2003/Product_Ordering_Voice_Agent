/**
 * SpeechToText.transcribe(wavBuffer, opts) implementation for Sarvam's Saaras
 * model (POST /speech-to-text, multipart/form-data, api-subscription-key auth —
 * verified live against the real API during development). Swappable for
 * sttWhisper.js via config.speechProvider with zero orchestrator changes.
 */
import { config } from "../config.js";

const ENDPOINT = "https://api.sarvam.ai/speech-to-text";

/**
 * @param {Buffer} wavBuffer - a complete WAV-encoded utterance
 * @param {{languageCode?: string}} [opts] - BCP-47 code, or "unknown" to auto-detect
 * @returns {Promise<{text: string, languageCode: string|null}>}
 */
export async function transcribe(wavBuffer, { languageCode = "unknown" } = {}) {
  const form = new FormData();
  form.append("file", new Blob([wavBuffer], { type: "audio/wav" }), "audio.wav");
  form.append("model", "saaras:v4");
  form.append("language_code", languageCode);
  form.append("mode", "transcribe");

  const resp = await fetch(ENDPOINT, {
    method: "POST",
    headers: { "api-subscription-key": config.sarvam.apiKey },
    body: form,
  });

  if (!resp.ok) {
    const bodyText = await resp.text().catch(() => "");
    const err = new Error(`Sarvam STT failed (${resp.status}): ${bodyText}`);
    err.status = resp.status;
    throw err;
  }

  const data = await resp.json();
  return { text: data.transcript ?? "", languageCode: data.language_code ?? null };
}

/**
 * TextToSpeech.synthesize(text, opts) implementation for Sarvam's Bulbul model
 * (POST /text-to-speech, JSON, api-subscription-key auth — verified live
 * against the real API during development). Swappable via config.speechProvider.
 */
import { config } from "../config.js";
import { decodeBase64Audio } from "./audioUtils.js";
import { supportsTts } from "./languageCodes.js";

const ENDPOINT = "https://api.sarvam.ai/text-to-speech";
const MAX_TEXT_LENGTH = 2500;

/**
 * @param {string} text
 * @param {{languageCode: string, speaker?: string}} opts - languageCode is a Sarvam BCP-47 code
 * @returns {Promise<{audioBuffer: Buffer, format: "wav"}|null>} null if this language has no Bulbul voice
 */
export async function synthesize(text, { languageCode, speaker = "shubh", speechSampleRate } = {}) {
  if (!supportsTts(languageCode)) return null;

  const resp = await fetch(ENDPOINT, {
    method: "POST",
    headers: { "api-subscription-key": config.sarvam.apiKey, "Content-Type": "application/json" },
    body: JSON.stringify({
      text: text.slice(0, MAX_TEXT_LENGTH),
      language_code: languageCode,
      speaker,
      model: "bulbul:v3",
      ...(speechSampleRate ? { speech_sample_rate: speechSampleRate } : {}),
    }),
  });

  if (!resp.ok) {
    const bodyText = await resp.text().catch(() => "");
    const err = new Error(`Sarvam TTS failed (${resp.status}): ${bodyText}`);
    err.status = resp.status;
    throw err;
  }

  const data = await resp.json();
  const audioBuffer = decodeBase64Audio(data.audios.join(""));
  return { audioBuffer, format: "wav" };
}

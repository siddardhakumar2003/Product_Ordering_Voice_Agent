/**
 * PCM/WAV framing helpers. The WS binary contract (see wsHandler.js) is one
 * complete utterance per frame as raw 16-bit PCM, mono, 16 kHz — VAD on the
 * browser side already finds the utterance boundary, so the server only
 * needs to wrap bytes into a real container both STT providers accept.
 */

const SAMPLE_RATE = 16000;
const NUM_CHANNELS = 1;
const BITS_PER_SAMPLE = 16;

/** Wraps raw PCM16LE mono samples in a minimal WAV header. */
export function pcm16ToWav(pcmBuffer, sampleRate = SAMPLE_RATE, numChannels = NUM_CHANNELS) {
  const blockAlign = numChannels * (BITS_PER_SAMPLE / 8);
  const byteRate = sampleRate * blockAlign;
  const dataSize = pcmBuffer.length;

  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + dataSize, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16); // fmt chunk size
  header.writeUInt16LE(1, 20); // PCM format
  header.writeUInt16LE(numChannels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(BITS_PER_SAMPLE, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(dataSize, 40);

  return Buffer.concat([header, pcmBuffer]);
}

export function decodeBase64Audio(base64) {
  return Buffer.from(base64, "base64");
}

/**
 * Splits a reply into sentence-ish chunks for streaming TTS playback
 * (synthesize+send per sentence, rather than waiting for the whole reply —
 * the perceived-latency win called out in the plan's voice wiring).
 */
export function splitIntoSentences(text) {
  return text
    .split(/(?<=[.!?।])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

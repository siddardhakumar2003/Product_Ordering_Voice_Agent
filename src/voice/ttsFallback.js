/**
 * TextToSpeech fallback. There's no free hosted TTS equivalent to Groq's
 * Whisper-for-STT fallback, so rather than wire a second paid provider just
 * for a rarely-used path, this signals "no audio available" — the caller
 * (wsHandler.js) already sends the reply as a text transcript regardless of
 * whether audio synthesis succeeds, so the call degrades to text-only
 * instead of failing.
 */
export async function synthesize() {
  return null;
}

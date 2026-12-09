/** Converts the Float32 [-1,1] samples @ricky0123/vad-web hands back into PCM16LE bytes — the binary WS contract src/voice/wsHandler.js expects (raw PCM16LE mono 16 kHz, one utterance per frame). */
export function float32ToPcm16(float32Array) {
  const buffer = new ArrayBuffer(float32Array.length * 2);
  const view = new DataView(buffer);
  for (let i = 0; i < float32Array.length; i++) {
    const s = Math.max(-1, Math.min(1, float32Array[i]));
    view.setInt16(i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return buffer;
}

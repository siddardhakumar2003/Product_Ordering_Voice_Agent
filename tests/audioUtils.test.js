import { describe, it, expect } from "vitest";
import { pcm16ToWav, decodeBase64Audio, splitIntoSentences } from "../src/voice/audioUtils.js";

describe("pcm16ToWav", () => {
  it("produces a valid 44-byte WAV header followed by the PCM data", () => {
    const pcm = Buffer.from([1, 2, 3, 4, 5, 6]);
    const wav = pcm16ToWav(pcm, 16000, 1);

    expect(wav.length).toBe(44 + pcm.length);
    expect(wav.toString("ascii", 0, 4)).toBe("RIFF");
    expect(wav.toString("ascii", 8, 12)).toBe("WAVE");
    expect(wav.readUInt32LE(24)).toBe(16000); // sample rate
    expect(wav.readUInt16LE(22)).toBe(1); // num channels
    expect(wav.readUInt16LE(34)).toBe(16); // bits per sample
    expect(wav.readUInt32LE(40)).toBe(pcm.length); // data size
    expect(wav.subarray(44)).toEqual(pcm);
  });
});

describe("decodeBase64Audio", () => {
  it("round-trips a base64 string back to the original bytes", () => {
    const original = Buffer.from("hello wav bytes");
    const encoded = original.toString("base64");
    expect(decodeBase64Audio(encoded)).toEqual(original);
  });
});

describe("splitIntoSentences", () => {
  it("splits on standard sentence terminators", () => {
    expect(splitIntoSentences("Hello there. How are you? Great!")).toEqual(["Hello there.", "How are you?", "Great!"]);
  });

  it("splits on the Hindi/Marathi danda (।)", () => {
    expect(splitIntoSentences("नमस्ते। आप कैसे हैं।")).toEqual(["नमस्ते।", "आप कैसे हैं।"]);
  });

  it("returns a single-element array for text with no terminator", () => {
    expect(splitIntoSentences("just one clause")).toEqual(["just one clause"]);
  });

  it("drops empty fragments", () => {
    expect(splitIntoSentences("One.   Two.")).toEqual(["One.", "Two."]);
  });
});

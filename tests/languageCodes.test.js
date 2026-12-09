import { describe, it, expect } from "vitest";
import { toSarvamLanguageCode, fromSarvamLanguageCode, supportsTts } from "../src/voice/languageCodes.js";

describe("toSarvamLanguageCode", () => {
  it("maps every real Preferred_Language value in the data", () => {
    const names = ["Assamese", "Bengali", "Gujarati", "Hindi", "Kannada", "Malayalam", "Marathi", "Odia", "Tamil", "Telugu"];
    for (const name of names) {
      expect(toSarvamLanguageCode(name)).toMatch(/^[a-z]{2,3}-IN$/);
    }
  });

  it("maps the orchestrator's short codes too", () => {
    expect(toSarvamLanguageCode("hi")).toBe("hi-IN");
    expect(toSarvamLanguageCode("en")).toBe("en-IN");
  });

  it("falls back to unknown for an unrecognized value", () => {
    expect(toSarvamLanguageCode("Klingon")).toBe("unknown");
  });
});

describe("fromSarvamLanguageCode", () => {
  it("round-trips back to the orchestrator's stored form", () => {
    expect(fromSarvamLanguageCode("hi-IN")).toBe("hi");
    expect(fromSarvamLanguageCode("od-IN")).toBe("Odia");
  });

  it("returns null (never a false mismatch) for an unrecognized code", () => {
    expect(fromSarvamLanguageCode("xx-XX")).toBeNull();
  });
});

describe("supportsTts", () => {
  it("Assamese has STT but no Bulbul voice", () => {
    expect(supportsTts("as-IN")).toBe(false);
  });

  it("Hindi and the other 8 languages have a voice", () => {
    expect(supportsTts("hi-IN")).toBe(true);
    expect(supportsTts("od-IN")).toBe(true);
  });
});

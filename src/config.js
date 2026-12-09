import "dotenv/config";
import path from "node:path";

export const config = {
  dbPath: process.env.DB_PATH ?? path.resolve(process.cwd(), "data/marico.db"),
  xlsxPath: path.resolve(process.cwd(), "data/Marico_Synthetic_Data.xlsx"),
  port: Number(process.env.PORT ?? 3000),

  // Groq kept only for the Whisper STT fallback (src/voice/sttWhisper.js) — not the LLM anymore.
  groq: {
    apiKey: process.env.GROQ_API_KEY ?? "",
  },
  gemini: {
    // Sole LLM provider. An ordered pool, not just one key: llmClient.js uses the first until it's
    // rate-limited, then sticks to the next for the rest of the process's lifetime. Keys should come
    // from separate Google accounts/projects — same-project keys share one quota bucket and this
    // pool buys nothing.
    apiKeys: [process.env.GEMINI_API_KEY_1, process.env.GEMINI_API_KEY_2, process.env.GEMINI_API_KEY_3].filter(Boolean),
    model: process.env.GEMINI_MODEL ?? "gemini-3.5-flash-lite",
  },
  sarvam: {
    apiKey: process.env.SARVAM_API_KEY ?? "",
  },
  speechProvider: process.env.SPEECH_PROVIDER ?? "sarvam",
};

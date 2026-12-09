import "dotenv/config";
import path from "node:path";

export const config = {
  dbPath: process.env.DB_PATH ?? path.resolve(process.cwd(), "data/marico.db"),
  xlsxPath: path.resolve(process.cwd(), "data/Marico_Synthetic_Data.xlsx"),
  port: Number(process.env.PORT ?? 3000),

  groq: {
    apiKey: process.env.GROQ_API_KEY ?? "",
    smallModel: process.env.GROQ_SMALL_MODEL ?? "openai/gpt-oss-20b",
    largeModel: process.env.GROQ_LARGE_MODEL ?? "openai/gpt-oss-120b",
  },
  gemini: {
    apiKey: process.env.GEMINI_API_KEY ?? "",
    model: process.env.GEMINI_MODEL ?? "gemini-3.5-flash-lite",
  },
  sarvam: {
    apiKey: process.env.SARVAM_API_KEY ?? "",
  },
  speechProvider: process.env.SPEECH_PROVIDER ?? "sarvam",
};

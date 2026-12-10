import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      "/api": "http://localhost:3000",
      "/ws": { target: "ws://localhost:3000", ws: true },
    },
  },
  // No optimizeDeps.exclude here. vad-web is CommonJS and does a top-level
  // require("onnxruntime-web/wasm") — excluding either package individually
  // breaks the other: excluding vad-web serves its raw `exports.X = ...` as-is
  // ("exports is not defined"); excluding onnxruntime-web instead leaves its
  // require() target marked external, which esbuild can't convert to a static
  // import and falls back to a runtime require() the browser doesn't have
  // ("Dynamic require of 'onnxruntime-web/wasm' is not supported"). Letting
  // Vite pre-bundle both together avoids both failure modes; the wasm runtime's
  // own asset lookup is instead redirected with baseAssetPath/onnxWASMBasePath
  // in useCallSocket.js, pointed at the local copies in public/vad/.
});

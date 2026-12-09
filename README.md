# Marico AI-Powered General Trade Telecalling Agent

A working prototype of a voice AI agent that calls a General Trade (kirana/provision store)
retailer, converses naturally in Hindi/English (with mid-call code-switching), recommends
products from purchase history, captures an order with an explicit confirmation step, and
escalates to a human when it can't cope.

Built for Marico's "AI-Powered General Trade Telecalling" build challenge. Deliverables B–E
(architecture, business logic, business impact, roadmap) live in [`docs/`](docs/).

## Assumptions

- **Scope is the prototype, not a production telephony system.** There is no outbound
  dialing/SIP/telephony integration — "calling a retailer" means opening a browser mic session
  against a retailer picked from the seeded dataset and talking to the agent in real time, or
  driving the same orchestrator over text for fast iteration.
- **The Excel workbook (`data/Marico_Synthetic_Data.xlsx`) is the only source of retailer,
  product, inventory, purchase-history and scenario data.** It is seeded into SQLite once at
  setup time (`npm run seed`); the running app never invents or looks up retailer/product facts
  from anywhere else. `data/marico.db` is derived, gitignored, and safe to delete/re-seed.
- **The LLM is a hosted, free-tier API, not a locally fine-tuned/self-hosted model** — this
  machine has no GPU, so local fine-tuning (even a stretch 3B model) was out of scope for the
  prototype and is documented only as a roadmap item in `docs/architecture.md`.
  - **Gemini is the sole LLM provider**, accessed through a pool of up to 3 of your own API keys
    (`GEMINI_API_KEY_1/_2/_3`). The architecture resends the full system prompt + tool schemas on
    every tool-calling round-trip, which collided with Groq's free-tier per-minute token cap on
    every usable model — Groq was dropped as the LLM provider for exactly that reason (it's kept
    only as a hosted Whisper STT fallback, `src/voice/sttWhisper.js`, unrelated to the LLM path).
    The client tries the current key until it's genuinely rate-limited (not just a transient
    error), then sticks to the next for the rest of the process's lifetime — see
    `src/orchestrator/llmClient.js` for the exact retry/rotation rules per error type.
  - A small/large model-tier split still exists for routing (`src/orchestrator/router.js`) —
    both tiers now call the same Gemini model; the split controls prompt depth, not which
    provider/model answers.
  - Requires **your own free-tier Gemini API key(s)** — none are bundled or shared in this repo.
    The agent degrades gracefully (forces an escalation, never crashes or fabricates an order) if
    every configured key is exhausted or the provider is down.
- **STT/TTS is Sarvam AI** (Saaras STT + Bulbul TTS), chosen for Hindi/Hinglish code-switching
  quality, behind a swappable interface (`SPEECH_PROVIDER=sarvam|fallback` in `.env`) so a
  different provider can be substituted without touching the orchestrator.
- **Plain JavaScript end-to-end** — `.js` on the Node backend, `.jsx` for React components, no
  TypeScript anywhere. Business-rule schemas use `zod` for runtime validation only.
- **Business rules live in code, never only in a prompt.** Stock/MOQ checks, unit matching,
  pricing, the confirmation-before-write gate, and escalation/complaint logging are all
  deterministic functions in `src/gateway/`, re-validated regardless of what the LLM intends —
  the LLM handles language understanding/generation and judgment calls (ranking, phrasing), not
  arithmetic or safety-critical checks. The confirmation step itself goes further than just
  gating: on a plain "yes"/"no" to a pending order readback, in any of the 10 preferred
  languages in the data (native-script and common romanized forms both recognized —
  `src/orchestrator/router.js`), `src/orchestrator/turnLoop.js` calls `create_order` directly and
  replies with a fixed success message — no LLM call happens on that turn at all on the happy
  path, only as a fallback if the order genuinely can't be placed (e.g. stock moved since the
  readback).
- **The first order readback of a call always carries a product recommendation, computed
  deterministically from real signals** (cross-sell hint, preferred brand, replenishment due,
  category/upsell/co-purchase affinity — `src/gateway/tools.js`'s `pendingRecommendationSuggestion`),
  even if the model never explicitly pitched one itself. One nudge per call, folded into the same
  sentence as the summary and confirmation question — never a separate pitch exchange. Declining
  it (or saying nothing about it) moves straight to the original order; naming it adds it to the
  cart and re-confirms the updated total.
- **Placing an order actually decrements `distributor_inventory.available_stock_units`** by the
  ordered quantity (atomically, alongside the order write) — so stock genuinely runs down across
  calls in the same session rather than staying static while orders accumulate.
- **An escalation (do-not-call, human handoff, a forced escalation after a provider/tool
  failure) records the business event but never force-ends the call connection.** The retailer
  can keep asking questions until they explicitly end the call (or disconnect) —
  `src/voice/wsHandler.js` sends these as a non-terminal `notice`, not `call_ended`.
- **The tool-calling round-trip budget (`MAX_TOOL_ROUNDTRIPS = 14` in
  `src/orchestrator/llmClient.js`) is empirically tuned against observed model behaviour, not a
  formally proven bound.** See "Is 14 actually enough?" in `docs/business_logic.md`.
- **Demo retailer selection substitutes for a dialer**: the frontend lets the operator pick any
  of the 100 seeded retailers and start a simulated call; no real phone number is dialed.
- A `.env` file with real API keys is required to run anything that talks to an LLM or to
  Sarvam (seeding, the server, and the scenario scripts that exercise the live pipeline). Without
  keys, only the pure business-logic unit tests (`npm test`) run.

## Tech stack

| Concern | Choice |
|---|---|
| Backend | Node.js 20+, Fastify, plain JavaScript (ES modules) |
| Realtime transport | `@fastify/websocket` (`/ws/call`), REST (`/api/*`) |
| Database | SQLite via `better-sqlite3`, seeded from the provided xlsx |
| LLM | Gemini only, pool of up to 3 API keys with rotation on genuine rate-limit (small+large tiers both route here) |
| STT/TTS | Sarvam AI, behind a swappable provider interface |
| Frontend | React (plain `.jsx`), Vite dev server / static build |
| Client-side VAD | `@ricky0123/vad-web` (Silero VAD, WASM, runs in the browser) |
| Tests | Vitest |

## Prerequisites

- Node.js 20+ and npm
- A modern browser with microphone access (Chrome/Edge recommended) for the voice demo
- A free-tier **Gemini** API key (required — `GEMINI_API_KEY_1`; `_2`/`_3` are optional extra
  capacity from separate Google accounts/projects) and, optionally, **Sarvam** (STT/TTS) — the
  unit tests (`npm test`) work without any keys at all; the text-mode scripts need `GEMINI_API_KEY_1`

## Setup

```bash
# 1. Install backend dependencies (repo root)
npm install

# 2. Install frontend dependencies
cd web && npm install && cd ..

# 3. Configure API keys
cp .env.example .env
# then edit .env and fill in GEMINI_API_KEY_1 (required; GEMINI_API_KEY_2/_3 optional extra
# capacity) and SARVAM_API_KEY (optional — voice STT/TTS)

# 4. Seed the database from the provided Excel workbook
npm run seed
```

`npm run seed` is idempotent (drops and recreates all tables), so it also doubles as a reset to
a clean demo state between runs.

## Running

### Full voice demo (backend + frontend)

```bash
# Terminal 1 — backend (Fastify server, REST + WS), from the repo root
npm run dev            # or: npm start  (no auto-reload)

# Terminal 2 — frontend dev server (Vite, proxies /api and /ws to :3000)
cd web && npm run dev
```

Open the printed Vite URL (typically `http://localhost:5173`) in a browser, pick a retailer,
and start a call. A push-to-talk button and a text-box fallback are both available if mic/VAD
isn't cooperating.

For a single-process production-style run (backend serves the built frontend as static files):

```bash
cd web && npm run build && cd ..
npm start               # serves web/dist at the backend's own port (3000)
```

### Text-mode (no voice, no browser — fastest way to exercise the conversation logic)

```bash
# Interactive chat — type as the retailer, see the agent's real replies turn by turn
npm run chat                 # lets you pick a retailer from a list
npm run chat -- R001         # or go straight to a specific retailer

# Run one scenario from the provided Call_Scenarios sheet through the real orchestrator
node scripts/run-scenario.js <SCENARIO_ID> [retailerId]
# e.g.
node scripts/run-scenario.js CS01

# Run the realistic multi-turn scenarios (place -> clarify -> readback -> confirm, language switch, etc.)
node scripts/run-scenario-multiturn.js [SCENARIO_ID ...]   # default: all of them
```

`npm run chat` (`scripts/chat.js`) is a free-form REPL: start with a greeting (e.g. "Hello") to
get the agent's opening identity check, then type whatever you want as the retailer — it prints
the agent's reply, tier, tool calls, and the live cart after every turn (`/state` to reprint the
cart, `/quit` or Ctrl+C to end). It drives the exact same `handleTurn()` the web UI's text-box
fallback and the voice pipeline both call — nothing scenario-specific or scripted about it.

All three scripts make real LLM calls and require `GEMINI_API_KEY_1` (and ideally `_2`/`_3` for
extra capacity) in `.env`.

### Tests

```bash
npm test
```

Runs the full Vitest suite (business rules, recommendation engine, gateway/schema wiring,
router, escalation paths, etc.) against the seeded SQLite database. No API keys are required —
LLM calls in the escalation-path tests are mocked.

### Optional: generate router-classifier training data

```bash
npm run generate-training-data
```

Produces `data/training_turns.jsonl` via Groq (auto-labeled, LLM-written phrasing only) for the
stretch-goal classifier notebook described in the architecture doc. Not required for the core
prototype.

## Project structure

```
data/        Provided xlsx (read-only) + generated SQLite db (gitignored)
scripts/     seed-db.js, run-scenario.js, run-scenario-multiturn.js, generate-training-data.js
src/         Backend: config, db, gateway (business rules + tool schemas), orchestrator
             (router, prompts, LLM client, turn loop), recommendation engine, voice (STT/TTS/WS)
web/         React frontend (Vite), plain JSX
tests/       Vitest suite
docs/        architecture.md / business_logic.md / business_impact.md / roadmap.md
```

## Known limitations

- No real outbound telephony — browser-mic/text-mode only (see Assumptions).
- The model is observed to be redundant with tool calls on some turns (re-checking the same
  fact, or re-reading a stale readback, several times per turn); the round-trip budget, dedup
  cache, and a growing set of deterministic forced-reply shortcuts in `llmClient.js` mitigate but
  don't eliminate this. Documented in `docs/business_logic.md`.
- Gemini's free tier is capped on **requests per day per key**, not tokens per minute — a demo
  that runs long on one key pool can still exhaust it; see the key-rotation rules in
  `src/orchestrator/llmClient.js` and the `GEMINI_API_KEY_1/_2/_3` note in `.env.example`.
- Full hand-written deterministic readback phrasing covers Hindi and English; other preferred
  languages in the dataset get deterministic facts with LLM-constrained translation/phrasing only.

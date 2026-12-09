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
- **LLMs are hosted, free-tier APIs, not a locally fine-tuned/self-hosted model** — this
  machine has no GPU, so local fine-tuning (even a stretch 3B model) was out of scope for the
  prototype and is documented only as a roadmap item in `docs/architecture.md`.
  - **Groq** (OpenAI-compatible tool-calling API) is primary, with two model tiers: a small/fast
    model for simple turns and a large model for anything ambiguous, multi-SKU, or
    exception-handling (see `docs/business_logic.md` for the routing rules).
  - **Gemini** free tier is an automatic fallback used only if Groq rate-limits mid-call.
  - Both providers require **your own free-tier API keys** — none are bundled or shared in this
    repo. The agent degrades gracefully (forces an escalation, never crashes or fabricates an
    order) if both providers are unavailable.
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
  gating: on a plain "yes" to a pending order readback, `src/orchestrator/turnLoop.js` calls
  `create_order` directly and replies with a fixed success message — no LLM call happens on that
  turn at all on the happy path, only as a fallback if the order genuinely can't be placed (e.g.
  stock moved since the readback).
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
| LLM | Groq (primary, small+large tiers) → Gemini (fallback) |
| STT/TTS | Sarvam AI, behind a swappable provider interface |
| Frontend | React (plain `.jsx`), Vite dev server / static build |
| Client-side VAD | `@ricky0123/vad-web` (Silero VAD, WASM, runs in the browser) |
| Tests | Vitest |

## Prerequisites

- Node.js 20+ and npm
- A modern browser with microphone access (Chrome/Edge recommended) for the voice demo
- Free-tier API keys for **Groq** (required) and, optionally, **Gemini** (fallback) and
  **Sarvam** (STT/TTS) — the text-mode scripts and unit tests work without any keys except Groq

## Setup

```bash
# 1. Install backend dependencies (repo root)
npm install

# 2. Install frontend dependencies
cd web && npm install && cd ..

# 3. Configure API keys
cp .env.example .env
# then edit .env and fill in GROQ_API_KEY (required), GEMINI_API_KEY and SARVAM_API_KEY (optional fallbacks)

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

All three scripts make real LLM calls and require `GROQ_API_KEY` (and ideally `GEMINI_API_KEY`)
in `.env`.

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
- Groq's large-tier model is observed to be redundant with tool calls on some turns (re-checking
  the same fact several times per turn); the round-trip budget and dedup cache mitigate but don't
  eliminate this. Documented in `docs/business_logic.md`.
- Full hand-written deterministic readback phrasing covers Hindi and English; other preferred
  languages in the dataset get deterministic facts with LLM-constrained translation/phrasing only.

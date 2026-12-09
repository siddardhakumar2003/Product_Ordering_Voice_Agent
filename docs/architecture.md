# Architecture & Technology Stack (Deliverable B)

Plain JavaScript end to end — `.js` on the Node backend, `.jsx` for React
components — no TypeScript, no build-time type checking anywhere. The one
deliberate exception is a single, optional, offline Kaggle notebook (Section
11 of the implementation plan) that never runs as part of the deployed app.

## Module-by-module

| Module | What it does | Tech | Where |
|---|---|---|---|
| **Data layer** | One-time ETL from the given Excel workbook into normalized SQLite tables (retailers, products, purchase history, distributor inventory, preferences, call scenarios) plus runtime tables (calls, orders, order_lines, callbacks, escalations) | `better-sqlite3` (synchronous SQLite), `xlsx` (SheetJS, seed-time only) | `scripts/seed-db.js`, `src/db.js` |
| **Gateway / business rules** | The only layer allowed to touch the DB on the model's behalf; re-validates every write independently of model intent (stock, MOQ, unit match, pricing, the confirmation gate, and — enforced here rather than left purely to the prompt — the mandatory pre-readback cross-sell/upsell attempt, which `generate_readback` refuses to skip past). `create_order` also decrements `distributor_inventory.available_stock_units` atomically alongside the order write, so stock genuinely runs down across calls instead of staying static | Plain JS functions, `zod` for runtime schema validation | `src/gateway/tools.js`, `src/gateway/validators.js`, `src/gateway/schema.js` |
| **Tool schemas for the LLM** | One zod schema per tool doubles as the JSON-schema the LLM's function-calling sees, via `zod.toJSONSchema()` — the shape the model is told to call with and the shape the gateway validates can never drift apart | `zod` | `src/gateway/schema.js` |
| **Recommendation / cross-sell / upsell engine** | Computes raw, explainable signals per in-stock candidate (purchase history, popularity, co-purchase, upsell-sibling, the business-given cross-sell hint, preferred-brand affinity) — ranking is normally the LLM's judgment call, via `get_recommendation_candidates`/`offer_recommendations` (below). As a deterministic floor under that judgment, `tools.js`'s `pendingRecommendationSuggestion()` also computes a weighted-sum top candidate itself (3× cross-sell hint, 2× preferred brand, 1× each of replenishment/category/upsell/co-purchase) and folds it into the first `generate_readback` of a call even if the model never pitched anything — so a first order summary always carries a real, signal-based nudge, "nothing scores" is still a valid (rare) outcome | Plain JS + raw SQL aggregation queries | `src/recommendation/engine.js`, `src/gateway/tools.js` |
| **Orchestrator / turn loop** | Per-utterance entry point: deterministic pre-checks (DNC, human-request, complaint-prefilter, identity gate, confirmation gate) run in code before any model call. The confirmation gate is more than a state flip: on a plain "yes"/"no" (any of the 10 preferred languages, native-script or romanized — `router.js`'s phrase lists), it calls `create_order` **directly** and replies with a fixed success message — the model is never invoked for that turn on the happy path, only as a fallback if `create_order` itself throws (e.g. stock drift), or if the reply mixes in something beyond a bare yes/no (e.g. naming the folded-in recommendation), which genuinely needs the model's judgment | Plain JS | `src/orchestrator/turnLoop.js`, `src/orchestrator/state.js` |
| **Router** | Small-vs-large tier classification and hard escalation triggers — a whitelist of recognizably-easy turn shapes; everything else defaults to the careful tier. A reply to a readback that bundled in a recommendation nudge is always forced to the large tier, even if the text looks like a plain yes/no, since that one case genuinely needs judgment rather than a keyword match | Plain JS, regex-based keyword/shape matching, no ML (an optional Kaggle-trained classifier is scoped as a future upgrade, Section 11 of the plan) | `src/orchestrator/router.js` |
| **Prompts** | System prompt: a `CALL_FLOW` outline (how a call normally chains together) plus one unified, numbered `RULEBOOK` (30+ exhaustive `SITUATION -> ACTION` rules — tool-reuse discipline, stock-safety, the readback/confirmation gate, the mandatory-once cross-sell attempt and how to resolve a reply to its folded-in nudge, the outbound-call identity framing, etc.), assembled around retailer context, live order-state JSON, and the tier instruction. Rules are recognized by meaning, not by matching a fixed phrase list, so they generalize across all of the data's preferred languages, not just Hindi/English | Plain JS template strings | `src/orchestrator/prompts.js` |
| **LLM client** | OpenAI-compatible-style chat-completions client; runs the bounded tool-calling round-trip loop against a pool of Gemini API keys, rotating to the next key only on a genuine rate-limit (never on a transient/overload error, so one stuck turn can't cascade through and burn the whole pool); dedupes repeated read-only tool calls within a turn, and separately detects several stuck-loop patterns (a repeated `generate_readback`, a mandatory cross-sell step that's already satisfied, a `resolve_order_items` loop where everything's actually already resolved) by calling the real next deterministic step itself instead of escalating or echoing stale/generic text | Plain `fetch`, no SDK. **Gemini only** (`gemini-3.5-flash-lite` by default, `GEMINI_MODEL` in `.env`) — Groq was dropped as the LLM provider (its free-tier per-minute token cap collided with resending the full prompt+schemas every round-trip) and is kept only as a hosted Whisper STT fallback, unrelated to this path | `src/orchestrator/llmClient.js`, `src/config.js` |
| **Speech-to-text** | Transcribes retailer audio in its original language (not translated to English — both LLM providers are natively multilingual) | **Sarvam AI Saaras** (`saaras:v4`), behind a swappable `SpeechToText` interface (`sttWhisper.js` exists as an alternate implementation) | `src/voice/sttSarvam.js`, `src/voice/speech.js` |
| **Text-to-speech** | Synthesizes the agent's reply in the matching language/voice | **Sarvam AI Bulbul** (`bulbul:v3`), behind a swappable `TextToSpeech` interface (`ttsFallback.js` exists as an alternate implementation) | `src/voice/ttsSarvam.js` |
| **Voice ingestion / VAD** | Detects utterance boundaries client-side, so VAD cost is paid on the demo machine's browser, not the server | `@ricky0123/vad-web` (Silero VAD, WASM), in the browser | `web/src/hooks/useCallSocket.js` |
| **Transport** | WebSocket control-envelope protocol (JSON) interleaved with binary audio frames, both directions. An escalation (do-not-call, human handoff, forced escalation) is sent as a non-terminal `notice` — it records the business event but the connection stays open until the retailer explicitly sends `end_call` or disconnects, so they can keep asking questions after an escalation instead of being cut off | `fastify`, `@fastify/websocket`, `@fastify/static` (serves the built frontend in production) | `src/voice/wsHandler.js`, `src/server.js`, `web/src/ws-protocol.js` |
| **Frontend** | Demo UI: retailer picker, call controls (incl. push-to-talk/text-box fallback), live transcript tagged by language/model tier, live order-state table, latency readout, language/escalation indicators | Plain `.jsx`, `react` + `react-dom`, built with `vite` | `web/src/App.jsx`, `web/src/components/*.jsx` |
| **Tests** | Unit tests for validators/recommendation/schema; scenario-driving scripts (single-turn and realistic multi-turn) run against the live orchestrator and real LLM providers | `vitest`; `scripts/run-scenario.js`, `scripts/run-scenario-multiturn.js` | `tests/*.test.js` |

## How "task completed" is actually detected

There isn't one answer — it depends on which of three distinct harnesses ran,
and they detect completion in genuinely different ways.

**1. `npm test` (vitest, 99 tests, `tests/*.test.js`) — fully automated, no
LLM involved for most of it.** Every test is a direct `expect()` assertion
against a gateway function, router decision, or recommendation score, run
synchronously against the seeded SQLite DB. Pass/fail is binary and
immediate — no human judgment, no LLM call (the one exception,
`llmClient.test.js`, mocks `global.fetch` so even the forced-escalation
branches are deterministic). This is what actually enforces the business
rules this project is graded on — stock limits, MOQ, pricing, the
confirmation gate, the readback-hash invalidation (CS17) — and it's the only
one of the three harnesses safe to run repeatedly without burning API quota.

**2. `scripts/run-scenario.js` (single abstract turn, live LLM) — no
automated detection at all.** It prints the scenario's `pass_criteria`
column straight from the `call_scenarios` table, then prints the real
agent reply and tool log underneath it — and stops there. There is no
comparison, no assertion, nothing that returns a pass/fail exit code. It
exists purely so a human can read both blocks side by side and judge
whether the behaviour matches. This is a real gap, not an oversight to
paper over: a one-line "statement" from `call_scenarios` is a scenario
*description*, not something spoken by a retailer, so there's no reliable
way to derive a pass/fail check from it automatically — judgment is exactly
what's needed there.

**3. `scripts/run-scenario-multiturn.js` (realistic multi-turn conversation,
live LLM) — automated, but hand-written per scenario, and only for 6 of the
19.** Each scenario drives a real back-and-forth conversation (actual
retailer-style utterances, not the scenario's abstract description), then
runs a `check(name, cond, detail)` helper against the **resulting DB rows or
final `orderState`** — e.g. CS04 asserts there's exactly one `orders` row
and its `order_lines` quantity is the corrected value (15), not the
original (10); CS13 asserts no `orders` row exists yet and no line exceeds
the known available stock (13 units); CS17 asserts the corrected quantity
(7) made it to the order and the original (10) didn't. Results tally into a
pass/fail count and the script's exit code (`process.exit(failCount > 0 ? 1
: 0)`), so it's genuinely automatable in CI. The ceiling on this approach:
it checks factual outcomes (right SKU, right quantity, right DB state), not
conversational quality or naturalness — which is exactly the dimension the
challenge brief itself weights as a separate, human-judged criterion
(Conversation Quality, 20%), so that gap is by design, not something this
harness is missing.

**Net picture**: code-level correctness is fully automated and trustworthy
(harness 1); factual, end-to-end outcomes for the 6 scenarios worth the
effort of scripting are automated (harness 3); everything else — including
every scenario not yet ported to harness 3, and conversation quality for
all of them — still depends on a human reading a transcript, which is
consistent with how the brief itself splits grading between automatable
criteria and judged ones.

## Roadmap to Scale to 5 Lakh Outlets/Day (Deliverable B)

This is an infrastructure-scaling story, distinct from the feature-scaling
RAG proposal below it — same underlying principle (the gateway/business-rule
layer is the part that must never change), different axis.

### Design pattern: one lightweight harness per active call, pooled against a small, shared LLM key pool

This is the core scaling idea everything below falls out of: the two things
that actually need to scale here — the number of concurrent retailer calls,
and the number of LLM requests per second — scale on genuinely different
axes, and the design already leans on that split rather than fighting it.
Nothing below requires building anything new; it's a direct consequence of
decisions already made in the running code (per-call state, and a fully
stateless LLM request shape).

- **One harness instance per active call, not one per retailer.**
  `turnLoop.js` plus the one `OrderState` object it owns is the entire
  per-call footprint — no model weights, no GPU, nothing but a small JS
  object and the last few turns of conversation (see the externalizable
  `Map` bullet just below). That's cheap to run, which is what makes it
  cheap to scale: at 5 lakh retailers/day, even a large fraction mid-call at
  the same instant is still just "more Node processes behind a load
  balancer," since the harness itself does no inference — only gateway
  calls to SQLite and one outbound request per turn to an LLM API.
- **The LLM layer behind it never needs to be partitioned per retailer,
  because it's never asked to remember anything.** Every single turn,
  `buildSystemPrompt()` rebuilds the *entire* context from scratch — the
  live order-state JSON, the retailer's profile, the real-time stock
  snapshot, the full rulebook — and sends it fresh (`prompts.js`). The LLM
  provider receives one complete, self-contained request per turn; it holds
  no session and no memory of its own between calls. That statelessness is
  exactly what lets a handful of LLM API connections serve an arbitrarily
  large harness fleet: since there's no session affinity and no
  provider-side state to keep in sync, any turn from any harness can go to
  any available LLM endpoint/key in the pool. Scaling the LLM layer is a
  function of **turn rate** (tool-calling round-trips per second, summed
  across every active call) rather than of **retailer count** — those two
  numbers are decoupled, and turn rate at 5 lakh retailers/day (most of
  which are short, low-round-trip calls, per the tier split below) is a
  much smaller number than "5 lakh simultaneous LLM sessions" would imply.
- **Concretely**: N harness processes, scaled to concurrent-call volume,
  all calling into the SAME small, shared LLM key pool (`llmClient.js`'s
  `callGemini()` — today up to 3 Gemini API keys with sticky rotation on
  rate-limit; at volume, a larger key/endpoint pool behind the same
  rotation logic, or just the provider's own autoscaled fleet behind one
  endpoint). "Small" describes the pool of keys/endpoints, not the model —
  both routing tiers call the exact same Gemini model today (see the LLM
  client row in the module table above); there is no separate smaller/
  cheaper model in play. That's the shape of a stateless microservice
  fan-in, not a per-tenant connection model — growing LLM capacity is
  "point more harness instances at the same, or a slightly larger, pool,"
  with no change to `llmClient.js`'s request shape at all.

The remaining bullets below are levers *within* this pattern — each one
reduces how much LLM throughput a given call volume actually needs, on top
of the harness/LLM split already being decoupled.

- **Per-call state is already isolated and trivially externalizable.**
  `OrderState` — the only per-call mutable state — lives in one process-local
  `Map<callId, state>` (`src/orchestrator/state.js`), never re-derived from
  chat history. Swapping that `Map` for Redis (or any shared store) to run
  many Node processes behind a load balancer is a change to
  `state.js` alone — nothing in `turnLoop.js`, `llmClient.js`, or the gateway
  needs to know where the state physically lives.
- **SQLite is explicitly a demo-time choice**, on an already-normalized
  relational schema (`src/db.js`). Only `db.js` and `gateway/tools.js` touch
  persistence directly, so moving to Postgres (or Marico's real OMS) at
  volume is a connection-layer change, not a schema rewrite.
- **The small/large tier split is the direct cost/latency lever at volume.**
  Most turns in practice (greetings, plain yes/no confirmations, straightforward
  reorders) route to the cheap/fast tier; only genuinely ambiguous, multi-item,
  complaint, or cross-sell-decision turns escalate to the careful tier
  (`src/orchestrator/router.js`). At 5 lakh outlets/day, this ratio is the
  single biggest cost control, and it's already measurable from
  `scripts/run-scenario-multiturn.js` runs (tier is logged per turn).
- **Rounds per turn is a second, independent cost/latency lever, below the
  tier split.** Every tool-calling round-trip inside a turn
  (`MAX_TOOL_ROUNDTRIPS = 14`, `src/orchestrator/llmClient.js`) is a full
  LLM API call — the model has been observed re-verifying already-known
  facts one tool at a time, or re-reading a stale readback, rather than
  batching several tool calls into a single response, which can push an
  ordinary turn from ~4 rounds to 10+ regardless of which tier it's on.
  Several of these specific patterns now get a deterministic forced reply
  from `llmClient.js` itself once detected, which caps the damage but
  doesn't reduce round count for a turn that hasn't hit the pattern yet.
  At volume, that's a
  direct multiplier on both latency and token spend per call, independent
  of the tier ratio above — see `docs/business_logic.md`'s "Is 14 actually
  enough?" for the current worst-case round count and why this number isn't
  a proven bound, just an empirically-tuned one. There's no telemetry on
  this yet (`toolLog.length` is available per turn but nothing logs it); a
  model evaluated specifically for reliably batching multiple tool calls
  per response would shrink this cost independently of the tier decision.
- **Fastify's async request handling already serves many concurrent calls
  per process** — scaling to volume is "more processes behind a load
  balancer plus the shared state store above," not an architectural rewrite.
- **Outbound dialing/consent/scheduling is explicitly out of scope for the
  prototype** (per the challenge brief: "any real outbound calling must be
  simulated or conducted only through an approved, consent-based setup"),
  but the hook points already exist in the data model: `do_not_call_flag`
  and `preferred_calling_window` (`retailer_preferences`) are exactly where
  a real telephony/CPaaS scheduling layer would plug in — see the "when to
  call a retailer" gap noted in Deliverable C above, which is the same gap
  from the opposite angle (the fields exist; nothing reads them yet to
  decide timing).
- **A free-tier LLM API (Gemini) is a prototype-only choice.** At 5 lakh
  outlets/day this must move to a paid tier with contracted throughput —
  today's build already surfaced exactly why this matters twice over: a
  single day of heavy *testing* (not even production load) fully exhausted
  Groq's free-tier per-minute token quota outright (the direct cause of
  dropping it as the LLM provider — its cap assumes short, infrequent
  requests, not resending the full prompt+schemas every round-trip), and
  separately exhausted Gemini's free-tier per-key daily request quota,
  which is why `llmClient.js` now pools up to 3 keys with rotation rather
  than relying on one. Both failure modes are informative, not just
  inconvenient — they're the clearest possible evidence for why production
  needs contracted capacity rather than stacking more free-tier keys.
- **Sarvam STT/TTS likewise sit behind a swappable interface already**
  (`SpeechToText`/`TextToSpeech`, `src/voice/`) specifically so throughput
  or coverage limits discovered at scale don't require touching the
  orchestrator.
- **Fine-tune a small open-source model to self-host the small tier, cutting
  latency rather than just cost.** Moving to a paid hosted tier (above) fixes
  the quota problem, but every small-tier turn still pays a network hop to a
  third-party API shared with other tenants. The small tier's job is
  narrow by design — it only ever handles the turn shapes `router.js`'s
  whitelist already recognizes as low-complexity: greetings, a plain yes/no
  against an already-issued readback, a single-SKU reorder matching known
  history, closing pleasantries. That's a realistic task for a fine-tuned
  **~3B-parameter open-source model** (e.g. Llama 3.2 3B Instruct, Qwen2.5-3B,
  Phi-3.5-mini) — small enough to self-host on owned inference infrastructure
  (vLLM/TGI on a dedicated GPU, not a shared multi-tenant API), which removes
  both the external network hop and exposure to that provider's own
  rate-limiting for the majority of turns by volume. The large tier — genuine
  ambiguity, cross-sell judgment, complaints, the turns where reasoning
  quality matters more than shaving milliseconds — stays on a more capable
  hosted model regardless; self-hosting *that* is a much bigger lift for
  comparatively less of the overall traffic. Training data would be real
  production call transcripts once there's enough volume — the same corpus
  already proposed for the optional router classifier (`docs/roadmap.md`)
  can double as fine-tuning data for this. Needs actual GPU infrastructure to
  train and serve, which is why it's roadmap, not prototype — this dev
  machine has no GPU (see the plan's Section 11 feasibility note), so both
  training and serving belong on proper cloud infrastructure once there's
  production volume to justify it.
- **A dedicated recommendation model, separate from the conversational LLM,
  conditioned on the current call's transcript so far plus this retailer's
  purchase history.** Today, ranking is one more judgment call made by
  whichever conversational tier (small/large) already happens to be handling
  the turn, inside the same bounded tool-calling loop
  (`get_recommendation_candidates` → `offer_recommendations` — see
  `docs/business_logic.md`'s "What products to recommend"), so every
  recommendation decision competes for that turn's round-trip budget and the
  same model capacity as order-capture itself. At volume, a smaller model
  purpose-built for ranking (e.g. a lightweight reranker/classifier, or a
  fine-tuned 3B-class model as in the point above — trained on real call
  transcripts plus `purchase_history`, labeled by which pitch actually led to
  an order) could take the same inputs
  (conversation-so-far + this retailer's history + the in-stock candidate
  signals `getRecommendationCandidates()` already computes) and return its
  top 3 directly, entirely decoupled from the main conversational loop. That
  split buys two things the current design doesn't: the recommendation step
  stops spending any of the 14-round budget (freeing it for actual
  order-capture reasoning), and it can run speculatively/in parallel with the
  conversational turn — pre-computed the moment a context SKU or retailer
  identity is known, rather than waited on mid-turn — instead of sitting on
  the critical path to the reply. `offer_recommendations`'s validation gate
  (stock/MOQ/cart/offered-cap, `src/gateway/tools.js`) is unchanged either
  way — this only changes which model *proposes* the picks, never which code
  path validates them.

## Scaling Enhancement: Query Classification + RAG Layer

> Scope note: this section is a **documented proposal for scale**, not part of the
> running prototype. Nothing described here is implemented — the prototype's
> existing structured-data tool-calling (`src/gateway/tools.js`, `src/gateway/schema.js`)
> is left exactly as-is. This answers the "architecture at scale" part of
> Deliverable B/E without touching the demo-time code path.

### Why the prototype doesn't need this

Every fact the prototype's agent can state — stock, price, purchase history,
product catalogue — lives in **structured** SQLite tables seeded straight from
Marico's own workbook. "Looking something up" is always a SQL query exposed as
an LLM tool call (`find_products`, `check_stock`, `get_purchase_history`, ...),
never a search over free text. At 20 SKUs and one synthetic dataset, there is
nothing unstructured to retrieve, so a RAG layer would add cost and failure
surface for no benefit.

### Why production scale is different

At real volume (the roadmap's 5 lakh outlets/day target), retailers will ask
things that structured master data was never designed to answer:

- Scheme/promotion terms and trade/credit policy details
- Product questions (ingredients, certification, shelf life, usage) that live
  in spec sheets and marketing collateral, not a `products` row
- Return/replacement/damaged-goods process questions
- FAQ-style questions about new launches or brand positioning

This content is unstructured, large, and changes on its own schedule (a new
scheme circular, an updated policy PDF) independent of the order-capture data
model — exactly the shape of problem RAG is for, and a poor fit for cramming
into a system prompt or hardcoding as SQL rows.

### Proposed shape: retrieval as just another tool, not a separate gate

An earlier draft of this section proposed a classify-first step that decided
*whether* to retrieve before running the existing tool-calling loop. That's
the wrong shape: the existing loop is already a classifier. Every turn, the
model is handed the full tool list and decides which one(s) fit the
utterance — that decision mechanism (`src/orchestrator/llmClient.js
runTurn()`, `src/gateway/schema.js`'s tool schemas) is exactly what tells
`check_stock` apart from `create_order` today, with no separate pre-step
routing to "the stock subsystem" vs. "the order subsystem." RAG should slot
into that same mechanism rather than get its own:

```
retailer utterance
  │
  ▼
system prompt + the SAME unified tool list, now including search_knowledge_base
  │
  ▼
LLM tool-calling loop (unchanged mechanism — runTurn())
  │
  ├─ picks find_products / check_stock / ... for order-capture facts
  ├─ picks search_knowledge_base for scheme/policy/product-info questions
  └─ picks both in one turn when the utterance needs both
```

`search_knowledge_base(query)` is added to `getToolSchemasForLlm()` next to
`find_products`/`check_stock`/etc., with its own zod schema like every other
tool. The model calls it exactly when it judges the utterance needs grounding
it doesn't already have — the same native judgment that already decides
*whether* to call `check_stock` at all rather than answer from memory. There
is no new always-on or sometimes-on retrieval step, and no flag deciding "this
query needs RAG" ahead of the loop — that decision is tool selection, which
the model already does every turn.

### 1. Document corpus & indexing (offline/batch)

Ingest Marico's actual unstructured content — product spec sheets, scheme/
promo circulars, trade policy documents, an FAQ knowledge base — chunk it,
embed it via a hosted embedding API (kept consistent with this project's
free-tier-friendly, no-local-GPU posture), and store it in a vector index.
The index is swappable (managed vector DB, or `pgvector` alongside the
relational data) behind one interface, the same pattern already used for
STT/TTS (`SpeechToText`/`TextToSpeech`) so the choice of vector store is never
load-bearing on the rest of the system.

### 2. The tool itself

`search_knowledge_base(query)` embeds the query, retrieves the top-k matching
chunks from the vector index, and returns them as its tool result — same
shape as `check_stock` returning a row from `distributor_inventory`. The
gateway-enforcement discipline already used everywhere else applies here too:
the tool result is the only source of truth the model is allowed to state
from; it's instructed to answer only from what the tool returned, and to fall
back to `escalate_to_human`/`request_callback` when retrieval returns nothing
relevant, rather than invent an answer — the same "restate given facts, never
invent" discipline already governing the order readback.

### Why this is additive, not a redesign

The structured path — order capture, stock/price enforcement, the
confirmation gate — is the safety-critical, revenue-generating core, and it
stays exactly as deterministic and code-enforced as it is today. RAG only
ever touches the advisory/informational surface (answering a question), never
the order/pricing/stock path. Adding `search_knowledge_base` as one more tool
doesn't replace or bypass the existing loop — it's one more entry in the same
list the model already picks from, so none of `src/gateway/tools.js`,
`src/orchestrator/llmClient.js`, or the business-rule validators change.

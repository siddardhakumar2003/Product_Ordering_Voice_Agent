# Progress log — 2026-12-09 session

Continued live-testing against the real pipeline. This session's focus:
converting the system prompt into one exhaustive, language-agnostic
rulebook, then fixing a real order-state corruption bug found via a live
transcript, then removing the model from the one step that genuinely didn't
need it at all.

## What got done

1. **Unified the system prompt into `CALL_FLOW` + `RULEBOOK`**
   (`src/orchestrator/prompts.js`). Replaced the old two-constant split
   (`PRIORITY_NOTE` + `BUSINESS_RULES`) with a single numbered, exhaustive
   29-rule `SITUATION -> ACTION` catalog plus a short 7-step flow outline —
   per explicit instruction that prompt tuning (not fine-tuning, which
   isn't feasible per-task) is the actual mechanism for forcing a specific
   model action per situation, so it needed to be unambiguous and complete
   rather than split across two differently-styled constants.
2. **Generalized rules 13, 19, 25, 27 to be language-agnostic.** They
   originally gave their trigger as a short list of example Hindi phrases,
   which a model can read too literally as *the* condition rather than an
   example — doesn't generalize to the other 8 preferred languages in the
   data. Each now states the situation by meaning/intent instead, with the
   original phrase kept only as one illustrative example.
3. **Found and fixed a real order-state corruption bug** via a live
   transcript where an order was genuinely placed (confirmed in the DB,
   correct total) but the UI panel stayed stuck on "awaiting confirmation"
   forever after. Root cause: `generateReadback()` unconditionally reset
   `confirmed: false` on every call, including a redundant call the model
   sometimes made *after* `create_order` had already succeeded — silently
   clobbering the confirmation flag on an order that was already placed.
   Fixed in three places:
   - `generateReadback()` (`src/gateway/tools.js`) is now a no-op on
     `confirmed`/`confirmationRequested` once `orderState.orderPlaced` is
     true.
   - New Rule 20a in the prompt tells the model explicitly: once an order
     is placed, never call `generate_readback` or `create_order` again.
   - `src/orchestrator/llmClient.js` now tracks the last successful
     `create_order` result and reports the real success (Rule 24's shape)
     instead of escalating or echoing stale readback text if the model
     gets stuck looping after the order already succeeded.
4. **Removed the model entirely from the "retailer said yes" step.** Once
   `confirmed` becomes true, there's no judgment left to exercise — Rule 20
   already said as much. `turnLoop.js`'s deterministic confirmation gate
   now calls `create_order` directly and replies with a fixed, data-backed
   success message, skipping the LLM round-trip for that turn completely on
   the happy path. Falls through to the normal model-mediated path only if
   `create_order` itself throws (e.g. stock drift since the readback) —
   that genuinely needs judgment, so it's left to the model as before.
   Verified directly (mocked and real-replay): the happy path now makes
   zero LLM calls; the failure path still correctly defers to the model.
5. **Hit Gemini's free-tier daily quota (500 req/day) mid-testing.**
   `GEMINI_ONLY = true` is still set from earlier in the build (no Groq
   fallback right now), so this is a hard stop until the quota resets —
   not a code bug. User chose to wait it out rather than revert to Groq.
6. **Updated all four `docs/*.md` deliverables, `README.md`, and the
   published architecture artifact** to match everything above —
   `business_logic.md`'s rulebook table/exception-handling section,
   `architecture.md`'s module table, `business_impact.md`'s order-conversion
   claim, and `roadmap.md`'s redundant-tool-calling gap entry.
7. **Added a mandatory, code-enforced cross-sell/upsell step between order-
   taking and confirmation.** Live transcripts showed a real gap: the
   proactive history-based pitch at call start was firing, but the
   pre-readback cross-sell/upsell attempt (already described by Rule 19)
   wasn't — calls went straight from taking items to the readback. Added a
   new `crossSellAttempted` flag (`src/types.js`, set by
   `get_recommendation_candidates`, deliberately distinct from
   `crossSellOffered`'s accepted-only tracking), and made
   `generate_readback` (`src/gateway/schema.js`) refuse to produce a
   readback on a call's first attempt until that flag is true — returned as
   a normal tool result, not a thrown error, so it can't accidentally force
   an unrelated escalation via `consecutiveToolErrors`. Rule 19 rewritten to
   state this as mandatory and ask for up to 3 signal-based picks
   (cross-sell and upsell both). Verified end-to-end with a mocked
   tool-call sequence: a model skipping straight to `generate_readback` gets
   blocked with an explicit instruction, then succeeds once it actually
   calls `get_recommendation_candidates`/`offer_recommendations` first.

## Known, flagged, not yet fully solved

- Gemini's free-tier daily quota is exhausted for roughly the rest of
  today; `GEMINI_ONLY` stays `true` per the user's own earlier instruction
  until they say otherwise.
- The general Groq large-tier redundant-tool-calling trait remains open —
  only the `generate_readback`-after-order-placed instance of it is now
  specifically handled, not the trait itself.
- Everything flagged at the end of the 2026-12-07/08 session below is still
  open except where superseded above (the duplicate-order bug's fix is now
  additionally covered by the deterministic confirm shortcut, which
  sidesteps that whole class of risk for the "yes" path specifically).

---

# Progress log — 2026-12-07/08 session

Picked up mid-build after the voice pipeline (M4/M5/M6) was finished and verified live. This
session's focus: validating the 19 `Call_Scenarios` end-to-end against the live Groq/Gemini
pipeline, not just unit tests.

## What got done

1. **Frontend voice wiring finished** — `web/src/App.jsx` fixed to match the rewritten
   `useCallSocket()` return shape (mic controls, latency breakdown). `npm install` +
   `npm run build` both clean; `@ricky0123/vad-web` confirmed lazy-loaded as its own chunk.
   Not yet verified in an actual browser (no browser tool available this session) — still
   needs a real mic/VAD click-through before demo day.

2. **Ran all 19 scenarios live** via `scripts/run-scenario.js` (single-turn) — found and fixed:
   - `find_products` tool added (model was hallucinating SKU IDs).
   - Missing `calls` table insert (FK violations on escalation/order writes).
   - Round-trip budget too tight + no re-verification prompt rule.
   - Silent crash on both-providers-down → now degrades gracefully.
   - Confirmation ("yes") was never wired to `orderState.confirmed` → fixed deterministically
     in `turnLoop.js` (mirrors the identity-verification gate).

3. **User asked to swap in a "better" Gemini model.** Investigated and found the real failure
   wasn't model quality — **every current Gemini model** (tested 2.5-flash, 3.5-flash-lite,
   flash-latest, 3-flash-preview) rejects a Groq-originated tool-call message for lacking a
   `thought_signature` field. Fixed properly in `src/orchestrator/llmClient.js`
   (`sanitizeForGemini`): collapses any assistant tool-call + its tool results into one
   `role: "system"` plain-text summary before sending to Gemini — avoids both the
   `thought_signature` requirement and a second bug it has (Gemini also refuses a request
   that ends on a "model" turn, so the collapsed message must be `role: "system"`, not
   `"assistant"`).
   - Landed on `gemini-3.5-flash-lite` as the fallback model. **Learned the hard way**:
     `gemini-3.6-flash` (tried first) has only a **20 requests/day** free-tier quota — burned
     through it from testing alone. Stick to "lite" models for anything free-tier-reliant.

4. **Re-ran all 19 scenarios** with the fix — zero forced escalations (down from 3 failures).
   Confirmed via DB inspection, not just console output (the script only prints LLM-initiated
   tool calls, not the deterministic forced ones like complaint-logging).

5. **Built `scripts/run-scenario-multiturn.js`** — a real multi-turn test harness (realistic
   retailer utterances across several turns, with automated DB/order-state assertions) for the
   6 scenarios a single-turn script can't properly exercise: CS01, CS04, CS05, CS13, CS14, CS17.

6. **Running the multi-turn tests surfaced two more real bugs, both fixed:**
   - **CS05 (language switch)**: `orderState.language` was set once at call start and never
     updated — a detected switch only forced "large tier" routing for that one turn, then
     silently reverted. Fixed in `turnLoop.js`: the switched-to language now persists, so the
     system prompt and (eventually) TTS voice selection follow the retailer, not the original
     preferred language.
   - **Duplicate-order bug (found via CS04)**: `upsert_order_line` was also fixed first (it
     invalidated the just-issued readback/confirmation on every call, even a no-op re-submit of
     the same quantity — this is Groq's `openai/gpt-oss-120b` model's fault for being
     extremely redundant with tool calls, re-verifying the same facts 5-15× per turn, but our
     code made that redundancy actively harmful). Then found something worse: **nothing stopped
     a second `create_order` call from writing a second, duplicate order** if the retailer
     repeated an affirmative after the order was already placed (very plausible in a real
     call — "haan confirm kar do" said twice). Added an `orderPlaced` flag to `OrderState`
     (`src/types.js`), checked in `canCreateOrder` (`src/gateway/validators.js`), set by
     `create_order`'s tool wrapper (`src/gateway/schema.js`). **Fixed and unit-tested (87/87
     passing after reseed)** but **not yet re-verified against the live multi-turn CS04 run** —
     that's the next thing to confirm tomorrow.
   - Also bumped `MAX_TOOL_ROUNDTRIPS` 8 → 14 and added an explicit "don't repeat an identical
     tool call in this turn" prompt rule — neither fully stopped the redundant tool-calling
     behavior (it's a trait of this specific Groq model), but both reduce how often it causes a
     forced escalation on an otherwise-correct turn.

## Known, flagged, not yet fully solved

- **Groq's `openai/gpt-oss-120b` (the "large" tier) is persistently redundant with tool
  calls** — repeating `find_products`/`check_stock`/`validate_quantity` for the same SKU
  5-15× within one turn, despite an explicit prompt rule against it. This is a latency/cost
  concern (and the proximate cause of the two bugs above), not yet a model swap — no better
  free-tier Groq "large" alternative was identified. Worth one more look tomorrow: either a
  stronger prompt, a code-level repeat-call breaker, or accepting it and documenting as a
  known characteristic in `docs/architecture.md`.
- Groq's free-tier TPM budget (8000/min) is tight enough that heavy back-to-back testing
  triggers the Gemini fallback path constantly — good for exercising it, but also means a
  real demo immediately after a testing session risks hitting it. Consider a cooldown before
  demo day, or request a paid-tier bump.

## Next steps (resume here tomorrow)

1. Re-run `node scripts/run-scenario-multiturn.js CS04` live to confirm the duplicate-order
   fix actually closes the gap (last run before this fix showed 2 orders created; the fix
   hadn't been tested yet when the session ended).
2. Run the remaining multi-turn scenarios: CS05, CS13, CS14, CS17 (not yet attempted this
   session).
3. Decide on the redundant-tool-calling issue above (prompt/code/accept-and-document).
4. Still outstanding from the original plan: the four `docs/*.md` deliverables
   (architecture, business_logic, business_impact, roadmap), and an actual live-browser
   mic/VAD test.

# Business Logic (Deliverable C)

> Scope note: every mechanism named below is already in the running code, at
> the file/line cited — nothing here is aspirational.

An explanation of how the agent decides the five things Deliverable C asks
about.

## When to call a retailer

The weakest-covered of the five, honestly. The data carries exactly the
fields this needs — `preferred_calling_window`, `purchase_frequency_days`,
`do_not_call_flag` (`scripts/seed-db.js`, loaded into `retailer_preferences`
and exposed via `lookupRetailer()` in `src/gateway/tools.js`) — and
`isDueForReplenishment()` (`src/recommendation/engine.js`) already computes
"due for reorder" from `days_since_last_order` vs. `purchase_frequency_days`.
But that computation currently only drives *what to recommend inside a
call*, not *which retailers to call today*. There is no scheduler: the
prototype is operator-triggered (pick a retailer from the dropdown, click
Start Call), and nothing currently checks `do_not_call_flag` or the calling
window before a call starts — `do_not_call_flag` can only be *set* mid-call
(`setDoNotCall()`, CS16), never *read* as a gate. Closing this gap for real
would mean a `getCallableRetailers()` function filtering by
`do_not_call_flag = false`, current time within `preferred_calling_window`,
and prioritizing by most-overdue — not built yet.

## What products to recommend

The *ranking judgment* — which products are actually worth pitching, and
why — belongs to the LLM, not a weighted formula: `get_recommendation_candidates`
(`src/gateway/tools.js`, backed by `getRecommendationCandidates()` in
`src/recommendation/engine.js`) hands the model the full in-stock candidate
pool, each product carrying the same raw signals a human rep would want on
a cheat sheet — the explicit business-given cross-sell hint from
`Retailer_Preferences.Cross_Sell_Opportunity`, preferred-brand affinity,
co-purchase similarity (other retailers who buy the current context SKU
also buy this one, computed directly from `purchase_history`),
replenishment-due, a hand-curated category-complement flag, overall
popularity (bought by how many of the other retailers), and whether this
retailer has ever ordered it before — plus the retailer's own profile
(segment, preferred brands) surfaced in the system prompt itself
(`src/orchestrator/prompts.js`). Nothing is pre-ranked or pre-filtered to a
top-N; the model weighs those signals itself and decides what's genuinely
relevant for *this* retailer, which is the thing a fixed weighted-sum
formula structurally can't do (e.g. "this is a small kirana, skip the
premium pack" isn't a signal you can hand-tune a weight for).

What **is** still enforced in code, never left to the model: the candidate
pool itself. `getRecommendationCandidates()` drops anything out of stock,
below MOQ, already in the cart, or already pitched this call before the
model ever sees it — so "which products exist to recommend" is a hard gate,
and only "which of those are worth it" is the model's call. The model's
picks then go through a second gate, `offer_recommendations`, covered under
cross-sell below — it can propose, but code decides what actually counts
as offered.

**A deterministic floor under the model's judgment, not a replacement for
it**: `pendingRecommendationSuggestion()` (`src/gateway/tools.js`) computes
its own weighted-sum top candidate (3× the explicit cross-sell hint, 2×
preferred-brand affinity, 1× each of replenishment-due/category-complement/
upsell-sibling/co-purchase) and folds it into the very first
`generate_readback` of a call if the model never pitched anything itself —
so a first order summary always carries a real, signal-based nudge rather
than silently skipping the opportunity because the model didn't act on
Rule 19. This is a genuine fallback, not a pre-ranking: if the model *did*
already run `offer_recommendations`, its accepted pick is used instead; the
formula only fires when there's otherwise nothing. It also carries the
candidate's `packSize`, not just `sellingUnit` — needed because several
SKUs in the catalogue share a generic selling unit (e.g. "piece") across
different pack sizes, so pack size is the only thing that actually
disambiguates which variant is being suggested.

**Roadmap idea, not built**: this ranking is currently done by whichever
conversational tier is already handling the turn, which means it shares that
turn's tool-call round-trip budget. A separate model dedicated to
recommendation — conditioned on the live transcript plus this retailer's
purchase history, run speculatively alongside the conversation rather than
inside its loop — could decouple that entirely. See `docs/architecture.md`'s
Roadmap to Scale.

## How much to recommend

`suggestQuantity()` (`src/recommendation/engine.js`): anchored to the
retailer's own buying pattern — `min(max(last_order_quantity_units,
round(average_monthly_quantity_units)), available_stock_units)` — capped so
it can never exceed live stock, regardless of what history suggests.

## When to cross-sell (and upsell)

Cross-sell (a *different* product) and upsell (a *bigger pack of the same*
product) are genuinely different things, which is why `offer_recommendations`
(`src/gateway/tools.js`) requires the model to declare a `pitchType` —
`cross_sell`, `upsell`, `replenishment`, or `new_product` — for every pick,
rather than leaving the distinction implicit in prose. The signal that
makes an upsell pick possible in the first place is still computed in code:
`getUpsellSibling()` (`src/recommendation/engine.js`) finds the next-size-up
SKU in the same product line (same `product_name`/`brand`, higher
`mrp_inr`) as the item just discussed and flags it on that candidate as
`isUpsellSiblingOfContext` — the model sees the flag, decides whether a
trade-up pitch actually fits, and labels it `upsell` rather than `cross_sell`
if it goes ahead.

What's enforced in code, not just prompted: `offer_recommendations` caps
accepted picks at 3 per call (`MAX_RECOMMENDATION_OFFERS`) and records
every accepted SKU in `orderState.crossSellOffered` — so a pick the model
sends that's already in that list, already in the cart, out of stock, or
not a real SKU gets dropped into the result's `rejected` array with a
reason, never silently accepted, and the same item is never offered twice
regardless of whether the retailer accepted, declined, or ignored it the
first time.

## When to escalate to a human

Deterministic triggers in `src/orchestrator/turnLoop.js`, checked before any
model call: an explicit "talk to a person" keyword, two or more consecutive
tool/validation errors, and a complaint-keyword prefilter that always logs
regardless of what the model itself does (defense in depth). On top of that,
the model can itself reach for `escalate_to_human`, `request_callback`, or
`log_complaint` for ambiguity or a request it judges it can't resolve — see
the full breakdown below for exactly how "no"/decline/refusal cases map to
these mechanisms.

There's a third, separate escalation path that isn't the model choosing to
escalate at all — it's the system refusing to let a turn run forever or
guess when nothing is working. See "The tool-calling loop budget" below for
exactly how that one works.

---

# The Tool-Calling Loop Budget

Every turn, the model doesn't just reply once — it can call a tool, see the
real result, and decide what to do next, repeating that round-trip until it
has an actual answer. "Loop budget" is the cap on how many times that's
allowed to happen before the system gives up on this turn and hands off to
a human instead of letting it spin indefinitely.

## What one "round" is

One round = one model call, plus executing every tool call it asked for in
that response (`runTurn()`, `src/orchestrator/llmClient.js:132-209`). If the
model comes back with no tool calls at all, the round ends the turn
successfully — its text is the reply. If it asked for tools, their results
are appended to the conversation and the loop goes to the next round.

## The budget itself

```js
const MAX_TOOL_ROUNDTRIPS = 14;
```

This was raised from an original value of 8 after live testing this session
showed it wasn't enough headroom: the large-tier model was repeatedly
observed re-verifying facts it already had — e.g. calling `find_products`
for the same query five or more times in one turn — even with an explicit
prompt rule against it. At 8
rounds, that alone could exhaust the budget on a turn that should have
taken 4 rounds to complete, forcing an unnecessary escalation on an
otherwise perfectly answerable request. 14 gives enough headroom to absorb
that specific model quirk without changing what triggers the real failure
modes below.

A duplicate-call cache (`seenCalls`, scoped to five pure read-only tools —
`find_products`, `check_stock`, `get_purchase_history`, `validate_quantity`,
`get_recommendation_candidates`) also sits inside the loop: a repeated call
with identical arguments gets the cached result back immediately, with an
explicit "you already asked this, stop and move on" note, instead of
hitting the gateway again. This reduces *wasted* rounds but doesn't change
the budget itself — and, observed live this session, a model can still
choose to re-ask the same tool call again even after seeing that note, so
the budget is the backstop that actually guarantees termination, not the
cache.

**`generate_readback` gets its own, separate repeat-detector, not this
cache.** It's deliberately excluded from `seenCalls` above — it's a
stateful tool (it always resets `confirmationRequested`/`readbackHash`), and
its args are always `{}`, so blindly caching by args could serve stale text
if the cart genuinely changed between two calls in the same turn. Instead,
`generateReadbackRepeatCount`/`lastGenerateReadbackText`
(`src/orchestrator/llmClient.js`) always let the real tool run fresh, but
watch whether *consecutive* calls keep returning the exact same text — a
real "stuck" signal, since a genuinely new readback after a cart change
would differ and reset the counter. Three identical calls in a row forces
an early exit: using that text directly as the reply if no order has been
placed yet, or the real `create_order` success message if one has (see
"Rule 20/20a is mostly a backstop now" above) — never a bare escalation
over something that already has a perfectly good answer sitting in hand.

## Is 14 actually enough? — an honest, not-fully-provable answer

14 is an empirically-tuned number sized from *one specific observed failure
pattern* (the redundant re-verification above), not a mathematically proven
upper bound for every possible conversation shape — that distinction
matters, because the number of genuinely distinct tool calls a single turn
can legitimately need has grown since 14 was chosen. The heaviest realistic
turn today — a new order line *plus* a proactive recommendation pitch in
the same turn — now runs:

```
find_products -> check_stock -> validate_quantity -> upsert_order_line
  -> get_recommendation_candidates -> offer_recommendations
```

6 logically-distinct steps (was 5 before `get_recommendations` split into
two tools — see "What products to recommend" above), or 7 if that same turn
also ends with the retailer confirming (`generate_readback` on top). The
dominant risk isn't this count by itself — it's what happens if the
model's redundancy quirk fires on *several* of these tool types in the same
turn rather than just one, which could plausibly push a single turn into
the 10-12 round range, uncomfortably close to the cap.

What keeps the stakes of this low: exceeding the budget doesn't fail
silently or produce a wrong answer — it triggers `forcedEscalation`, which
writes an `escalations` row and hands off to a human (see below). So "is 14
enough" is really "how often does a turn force an unnecessary human
handoff that a smarter model wouldn't have needed" — a cost/UX question,
not a correctness one. There's currently no telemetry tracking how close
real turns get to the cap (`toolLog.length` is available on every turn's
result but nothing logs or warns on it) — the honest next step is
measuring this against real conversations rather than reasoning about it
further in the abstract.

**This is also a scalability lever, not just a reliability one.** Every
round is a full LLM API call — one round-trip's worth of latency and
token cost, regardless of whether that round turns out to be a necessary
step or a redundant re-verification. At 5 lakh outlets/day, a model quirk
that routinely pushes ordinary turns from 4 rounds to 10+ isn't just a
rare-escalation risk, it's a direct multiplier on both per-call latency
and the token spend `docs/architecture.md`'s scaling section already flags
as needing a paid, contracted tier. Reducing *rounds per turn* — e.g. by
getting a model that reliably batches multiple tool calls into one
response, rather than issuing them one at a time — is as real a cost
lever at volume as the small/large tier split itself; see the scaling
roadmap for where this is tracked.

## The two ways a turn can fail — neither ends the call anymore

**1. Every configured Gemini key is exhausted or down.** `callGemini()`
(`src/orchestrator/llmClient.js`) walks the key pool, retrying/rotating per
the rules above; if it runs out of keys the whole `try` block around the
loop catches that and returns immediately:

> "I'm having a little trouble connecting right now — let me get a
> colleague to call you back shortly."

**2. The budget runs out.** If the loop completes all 14 rounds and the
model still hasn't returned a final answer (it keeps calling tools instead
of concluding), the `for` loop simply ends and falls through to:

> "Let me connect you with a colleague who can help with this directly."

Both set `forcedEscalation: true` on the turn result. Neither is the model
deciding to escalate (that's the separate `escalate_to_human` tool call
covered above) — this is the *system* refusing to let a turn either hang on
a dead provider or loop forever without resolution.

## What forcedEscalation actually does downstream

`forcedEscalation: true` used to end the call outright
(`endCall()`/`call_ended`) — that was changed this session: a system-side
failure escalating to a human is a business event, not the retailer saying
they're done talking, so it no longer severs the connection.
`src/voice/wsHandler.js` now sends it as a non-terminal `notice` instead —
the frontend shows the same `EscalationBanner`, but `callId` stays live and
the retailer can keep asking questions (or the call just ends normally,
later, the same way any other call does: an explicit `end_call` or a real
disconnect).

Both failure branches in `runTurn()` also call `escalateToHuman()` directly
(`src/orchestrator/llmClient.js`) before returning, writing an actual
`escalations` row — `reason: "provider_failure"` with the underlying error
as `details`, or `reason: "tool_budget_exceeded"` with the last few tools
called — the same mechanism the deterministic human-request, complaint, and
consecutive-tool-error paths already use. This was a real gap earlier in
this build (provider-outage and budget-exhaustion escalations only changed
the `calls` row's status, with no corresponding followable record) — closed
once it surfaced, given this is exactly the failure mode most likely under
real provider rate limits, as this session's own testing demonstrated
repeatedly. Covered by `tests/llmClient.test.js`, which mocks both failure
modes and asserts the escalation row lands with the right reason and
retailer.

---

# Exception Handling: How "No" Is Handled

"No" isn't handled one uniform way — what a negative response *means*
depends entirely on what it's negative about, and the system responds with
exactly as much rigor as that specific case needs. There's a real spectrum,
from a full deterministic short-circuit down to one case that's currently
left to the model's own judgment.

## 1. "Don't call me again" — full deterministic short-circuit

`hasDoNotCallKeyword()` (`src/orchestrator/router.js`) is checked first, in
`turnLoop.js:83-86`, *before any model call at all*. If it matches, the code
sets `do_not_call_flag` on the retailer directly in the DB and returns a
fixed reply. The model never sees this turn — there's nothing for it to get
wrong.

## 2. "I want to talk to a person" — same, full short-circuit

`hasHumanRequestKeyword()` (`turnLoop.js:87-90`) calls `escalateToHuman()`
immediately with a fixed reply, also bypassing the LLM entirely.

## 3. "Yes"/"No" to an already-issued order readback — full deterministic short-circuit, no model call at all

The narrowest, most safety-critical branch in the system, and the only one
of the seven where the "yes" case is now handled exactly as strictly as the
"no" case. Both are checked only when `confirmationRequested && !confirmed`
(`turnLoop.js`), using `isAffirmative()`/`isNegative()` (`router.js`), whose
phrase lists now cover all 10 preferred languages in the data (native
script where the language has one and a confident romanized form —
"haan"/"ha ji", "sari", "kardo", "ہاں", "ହଁ", "হয়", etc. — plus the
negatives for each). Both helpers go through `isPureUtterance()`: the
*entire* trimmed reply must decompose into known affirmative/negative
tokens and filler words with nothing left over — a substring match isn't
enough. That's deliberate, not incidental: it's what keeps this branch safe
to fire even on a turn whose readback also carried a folded-in
recommendation nudge (see "A deterministic floor..." above) — accepting
that nudge by naming it ("haan, Saffola Gold bhi daal do") can never be a
*pure* utterance, so it already falls through to the model's judgment
instead of this shortcut; only a bare, unqualified yes/no ever reaches this
branch, where there is genuinely nothing left to be ambiguous about.

- **"No"**: the code — not the model — clears `confirmationRequested` and
  invalidates `readbackHash`, forcing a fresh `generate_readback` before
  `create_order` can be attempted again.
- **"Yes"**: `confirmed` is set, and — this is the part added after a real
  live failure (below) — the code then calls `createOrder()` **directly**,
  in the same deterministic branch, and returns a fixed Rule-24-shaped reply
  built from `createOrder`'s own result (`orderSuccessText()`,
  `src/gateway/tools.js`). The model is never invoked for this turn at all
  when the happy path holds. Only if `createOrder()` throws (e.g. stock
  moved since the readback) does the turn fall through to the normal
  model-mediated path, since *that* genuinely needs judgment (Rules
  15/26/29) — the deterministic branch doesn't try to improvise an
  explanation, it just gets out of the way.

**Why this exists**: a live call (see the Rule 20a note below) showed the
model unreliably completing the one sequence it had the least room to get
wrong — "confirmed is true → call create_order → report the result" — even
though that sequence carries zero actual judgment once `confirmed` is
already true. Routing it through the model anyway was pure unnecessary
surface area for exactly the kind of bug a tool-calling loop can produce
(re-verifying, looping, or narrating a plausible-sounding but unearned
success). Removing the model from this one step removes that entire failure
class rather than patching around more of its symptoms. The model never gets
to decide "the retailer said yes" OR "what happens next" — the code decides
both, deterministically, in one place.

**`createOrder()` also decrements stock, not just validates against it.**
Earlier in the build it re-checked `distributor_inventory.available_stock_units`
against every line but never wrote the decrement back — so stock could stay
static across a whole session's worth of confirmed orders. Fixed: the order
write and the stock decrement now happen inside one `db.transaction()`
(`src/gateway/tools.js`), so a confirmed order both records itself and
genuinely reduces what the next call's `check_stock`/`validate_quantity`
sees — closing the loop between "the order was placed" and "the DB reflects
it," which otherwise look identical from the reply text alone.

## 4. Declining the order outright (CS09/CS19) — tier-forcing only

`hasDeclineSignal()` ("not interested," "nahi chahiye," "no order," "abhi
nahi") only forces the **large** model tier in `classifyTurn()`
(`router.js:58`) — there is no hard-coded action behind it. The model is
expected to respond gracefully and reach for `request_callback` or end the
call politely, guided by the standing business rules rather than a fixed
branch. This is a deliberately weaker guarantee than #1–#3: "decline
gracefully, offer a callback" genuinely needs judgment, not a script, so the
hard-coded part of the design stops at "make sure the careful model handles
this, don't let the cheap model blow through it."

## 5. Declining a cross-sell/upsell pitch — handled by absence, not detection

There's no negative-keyword check for this at all, and none is needed:
nothing ever auto-adds the pitched SKU to the cart, so a decline is simply
the absence of a later `upsert_order_line` call for that SKU. Combined with
the one-pitch-per-call exclusion (`orderState.crossSellOffered`), the same
item is never re-pitched regardless of whether the retailer explicitly said
no or just didn't pick it up.

## 6. Price/discount pushback — enforced by a constraint, not by detecting "no"

`hasDiscountRequestKeyword()` forces the large tier; the actual refusal is
enforced by the standing rule "always use the price the tools give you,
never invent a price" (`src/orchestrator/prompts.js`) — the model has no
mechanism to grant a discount even if it wanted to, since nothing lets it
write a price itself. The "no" here is structural, not reactive.

## 7. The system saying "no" back to the retailer

The inverse direction: `validate_quantity` returning `exceeds_stock` (CS13)
or `unit_mismatch` (CS07) is the *system* declining the retailer's request,
enforced in `src/gateway/validators.js` independent of what the model wants
to claim. Covered in full in the quantity/unit-handling discussion above;
noted here for completeness since it's also a form of "no" in this flow.

## Fixed bug: the identity gate could permanently lock a call out

The opening identity check's `isAffirmative` branch used to be scoped to
`turnIndex === 1` specifically — only the retailer's very first reply after
the agent's opening line could ever flip `identityVerified` to `true`. Live
calls showed why that's wrong: a retailer's first reply is very often a
question ("what do you have?") rather than a plain yes, which Rule 1 handles
by having the model re-ask the identity question — but since the code-side
check never fired again on any later turn, `identityVerified` could never
become `true` for the rest of that call no matter what the retailer said
afterward, even a plain "yes" two turns later. Every identity-gated tool
(`get_purchase_history`, `get_recommendation_candidates`, etc.) kept throwing
for the whole remaining call, and since those throws counted toward
`consecutiveToolErrors`, the call force-escalated after just 2 such attempts
— reproduced on every single live test call during this build. Fixed by
dropping the `turnIndex === 1` restriction (`turnLoop.js`): the affirmative
check is now live on every turn until `identityVerified` actually becomes
true. Paired with that, a `permission_denied` tool error (this exact guard)
no longer counts toward `consecutiveToolErrors` at all (`llmClient.js`) —
same reasoning as Rule 19's cross-sell gate below: the model being blocked
by a guard it hasn't cleared yet is a routine, recoverable situation, not a
sign anything is actually broken.

## Known gap: no deterministic branch for a negative identity response

Every other "no" above either short-circuits in code or is at least named as
an explicit routing trigger. One case isn't: the opening identity check
("Am I speaking with Sharma Traders?") only has the `isAffirmative` branch
above — there is no matching `isNegative` branch. If the retailer says "no,
wrong number," nothing deterministic happens: `identityVerified` simply
stays `false`, and the turn falls through to the model with no explicit
instruction for this specific case. This is inconsistent with the rest of
the design (nothing else safety-adjacent is left purely to model judgment)
and is a reasonable next fix: add a matching deterministic branch
(apologize, confirm this isn't the intended retailer, end the call or offer
a callback) so identity-negative is handled with the same rigor as
everything above it.

# System Prompt Design: Situation → Decision, and Explicit Negatives

The design principle behind `src/orchestrator/prompts.js`, stated directly in
its own leading comment: *deciding WHICH action to take in a given situation
is scripted in the prompt itself ("prompt engineering"), not left to the
model's in-the-moment judgment* — the harness's role stays limited to
verifying whatever the model then does (every fact/write is computed and
checked in code, exactly as everywhere else in this gateway). This section
exists because several real live failures this build traced back to the
model having *no* explicit instruction for a specific branch point and
improvising — sometimes reasonably, sometimes not. Converting each one into
an explicit rule removed the improvisation, not the check.

The system prompt is built from two constants in `prompts.js`, both passed
through `buildSystemPrompt()` into every turn:

- **`CALL_FLOW`** — placed first, right after the role line. A 7-step map of
  how a call normally proceeds (identity → opening pitch → item resolution →
  cross-sell check → readback → confirmation → order creation →
  escalation-if-stuck), each step pointing at the rule number in `RULEBOOK`
  that actually governs it. It's an index, not an instruction on its own.
- **`RULEBOOK`** — placed last, after the retailer profile and the
  order-state JSON. One numbered list of exactly 29 `SITUATION -> ACTION`
  pairs — this *is* the decision logic. Originally this was two separately-
  maintained constants (a short "priority note" of the highest-stakes
  branch points, plus a longer prose list of mechanics); they were merged
  into one numbered rulebook on explicit instruction, because fine-tuning a
  model per task isn't an option here — prompt tuning *is* the mechanism for
  forcing a specific action per situation, so it needed to be made
  exhaustive and unambiguous rather than split across two different styles
  of phrasing.

## Situation → Action catalog (`RULEBOOK`, all 30 rules)

Numbers below match the rule numbers in the live prompt text exactly — "Rule
14" in this doc is "14." in `prompts.js`, not a re-numbering.

**Recognized by meaning, not by matching a fixed phrase list.** Rules 13, 19,
25, and 27 originally gave their trigger as a short list of example Hindi
phrases (e.g. "bas itna hi", "nahi, 15 kar dena") — read too literally by a
model as *the* condition rather than *an example* of it, which doesn't
generalize to the other 8 preferred languages in the data or to any phrasing
outside the list. Each now states the situation by intent instead ("the
retailer signals they're done adding items," "the retailer corrects
something they just said"), explicitly telling the model to recognize it
from meaning in whatever language is actually being spoken, with the
original phrase kept only as one illustrative example, never the boundary
of what counts.

| # | Situation | Action |
|---|---|---|
| 1 | `identityVerified` is false | Bare greeting + plain yes/no "am I speaking with [retailer]?" only — must not mention any brand, product, or retailer-summary detail until identity is confirmed |
| 2 | `identityVerified` is true (this turn or any earlier one) | Never ask for identity again (no mobile number/retailer code/OTP); never ask for any credential at all — this is an outbound call, that pattern belongs to inbound/support |
| 3 | Identity verified, retailer's main order not yet discussed | Call `get_purchase_history`/`get_recommendation_candidates` once; if something's due, pitch it with a concrete quantity in the pitch itself |
| 4 | A cart line already has the right SKU/quantity | Don't re-call `find_products`/`check_stock`/`validate_quantity` for it |
| 5 | Same tool, same arguments, already called this turn | Reuse the result — never call it again with the same arguments |
| 6 | Need a SKU not yet in `resolvedProducts` | Call `find_products`. Exactly 1 match → proceed. >1 match → ask which pack size. 0 matches → say plainly it's not carried, never guess a substitute |
| 7 | Retailer names one or more products+quantities in one message | Call `resolve_order_items` ONCE with all of them — never loop `find_products`/`check_stock`/`upsert_order_line` per item |
| 8 | `resolve_order_items` returns a result for an item | `resolved:true` → nothing more to do. `not_found`/`ambiguous` → ask them to clarify the name. `below_moq`/`exceeds_stock`/`unit_mismatch`/`invalid_quantity` → report the exact number, ask for a quantity fix, never a name fix |
| 9 | One `resolve_order_items` call returns a mix of resolved/unresolved items | State which are already added; ask only about the specific unresolved item(s) the retailer is answering right now |
| 10 | You bring up a specific product yourself | Always name the exact pack size, not just the brand |
| 11 | Need any product/stock/price/purchase-history fact | Must trace to a tool result this call — never your own general knowledge of real Marico products |
| 12 | Retailer's meaning is ambiguous and no other rule already resolves it | Ask a direct clarifying question — never guess the "most likely" option |
| 13 | Retailer accepts a pitch/item generically with no quantity settled, not via a recommendation pick | Ask directly for the quantity — never guess, never re-call lookup tools hoping it resolves itself |
| 14 | Retailer accepts a product pitched via `offer_recommendations` | Call `resolve_order_items` with one item: `query` = that pick's own `productName`+`packSize` verbatim; `quantityUnits` = retailer's own number or else that pick's own `suggestedQuantityUnits` — never invented |
| 15 | Requested quantity exceeds available stock | Never state/accept it as valid (the concrete handling is Rule 8's `exceeds_stock` case) |
| 16 | Need a price or order value | Always the tool-given value — never invented or recomputed |
| 17 | Want to pitch any recommendation | `get_recommendation_candidates` first (private, unranked) → decide shortlist (max 3) → `offer_recommendations` → only then speak; never narrate the raw candidate pool directly |
| 18 | Presenting accepted `offer_recommendations` picks | State each one's pitch type (cross_sell/upsell/replenishment/new_product); don't pad the shortlist to 3 for its own sake |
| 19 | `crossSellAttempted` still false, at least one line in the order, retailer seems done adding main items | Mandatory, not optional: call `get_recommendation_candidates` then `offer_recommendations` with up to 3 signal-based picks (cross-sell AND upsell) before the first `generate_readback` — enforced in code too, not just prompted (see below): the tool refuses and explains why if called first (`src/gateway/schema.js`) |
| 19a | Later in the same call, after Rule 19's attempt, the retailer explicitly asks to see something else/new/different | Call `get_recommendation_candidates`/`offer_recommendations` again — a bounded second attempt, `crossSellAttemptCount` tracks it (code-enforced, max 2 per call) — never a third time for any reason |
| 20 | `confirmed` is true | Call `create_order` now, this same turn — don't ask again |
| 20a | `orderPlaced` is already true (this turn or an earlier one) | Never call `generate_readback` or `create_order` again for the rest of this call — report the already-known result and continue normally. (Mostly a backstop now — see "Rule 20/20a is mostly a backstop now" below: the common "yes" path never reaches the model at all.) |
| 21 | Just called `generate_readback`, `confirmed` still false | Say the readback text and end the turn — never retry `create_order` this turn (`not_confirmed` is expected) |
| 22 | `confirmationRequested` true, `confirmed` false, retailer's latest message is a side question | Answer it, then explicitly re-ask for confirmation of the same pending order — never let it drop silently |
| 23 | Retailer changes the cart after a `generate_readback` already happened | Call `generate_readback` again before attempting `create_order` — the old one no longer covers the current cart |
| 24 | `create_order` succeeds | State the result in the fixed one-shot shape (order ID, items+qty, total, closing line) — never freeform, never from memory |
| 25 | Retailer directly asks for the order summary/recap right now | Treat as an immediate readback request, not a new item or a deferrable question — call `generate_readback` now and read it back verbatim |
| 26 | A cart line's live `stockForCartLines` shows fewer units than its `quantityUnits`, or "Out of stock" | Flag that item's situation plainly before any readback/confirmation — never confirm as if nothing changed |
| 27 | Retailer corrects or contrasts something they just said | Use only the new/final value — never average, combine, or keep both |
| 28 | You know the retailer's segment/sales/typical order value | Internal judgment data only — never state these numbers to the retailer |
| 29 | Something stays unresolved after a genuine attempt | `log_complaint` / `escalate_to_human` / `request_callback` as fits — never keep guessing or stalling |
| 30 | Calling `log_complaint` | Write `summary` as an actual summary for a human rep, in English regardless of call language — what happened, which order/product, what the retailer wants — never the retailer's raw words |

Rules 20–22 resolve a design tension that would otherwise be ambiguous on
its own: "confirmed" is a single boolean, but three different situations key
off it (freshly confirmed, not-yet-confirmed-so-stop, pending-with-a-side-
question) — without an explicit action per state combination, a model
reasonably but wrongly collapses two of them (e.g. treating a side question
as silently answering the pending yes/no, which is how the "haan, Saffola
Gold bhi de do" bug and similar ones happened earlier this build).

### Rule 19 is enforced in code too, not left purely to the prompt

Live transcripts showed the gap Rule 19 exists to close happening for real:
a call would go straight from taking the order items to the readback, with
no cross-sell/upsell attempt in between at all — the proactive pitch near
the *start* of the call (Rule 3, driven by purchase history) was firing,
but the mandatory *pre-confirmation* attempt wasn't, even though the rule
already said to do it. Since skipping this step has a real, measurable
revenue cost (a cross-sell/upsell opportunity that never gets raised), the
prompt rule alone wasn't enough — `generate_readback`'s gateway wrapper
(`src/gateway/schema.js`) now checks `orderState.crossSellAttempted` itself
and refuses to produce a readback (returning an explanatory tool result
instead) on a call's first attempt until it's true.

`crossSellAttempted` is set by `get_recommendation_candidates` the moment
the model actually looks at the candidate pool — deliberately a *different*
flag from `crossSellOffered` (which only records SKUs `offer_recommendations`
actually accepted). They have to be different: `offer_recommendations`'s
schema requires at least one pick, so a genuine "I checked, nothing fits"
outcome (a valid result per Rule 18) never touches `crossSellOffered` at
all — without the separate flag, the gate couldn't tell "never looked"
apart from "looked, nothing fit," and would either block forever or not
block at all.

### Fixed bug: no tool could ever answer a later "show me something new"

`get_recommendation_candidates` originally blocked outright after exactly
one call per call (Rule 19's mandatory pre-readback attempt). Live calls
showed the failure mode this caused: a retailer who, later in the same
call, explicitly asked to see a different/new product (a genuine, separate
question from the earlier pitch) got the hard block too — there was no
other tool that could answer it (`find_products` only resolves a product
the retailer *names*; a vague "something new" query returns nothing). The
model retried the blocked tool past the stuck-loop limit, and the harness's
own forced-clarification fallback then returned a generic "let's move on,
confirm or add something?" line that ignored the retailer's actual question
entirely — reproduced identically across a live test call.

Fixed by replacing the one-shot block with a 2-attempt budget
(`orderState.crossSellAttemptCount`, enforced in `src/gateway/schema.js`):
one for Rule 19's mandatory attempt, one more reserved for exactly this
later, explicit ask (Rule 19a) — still bounded, so a third call is blocked
the same way the second used to be. `buildForcedClarification`
(`src/orchestrator/llmClient.js`) also now distinguishes a stuck call that
was genuinely blocked (both attempts used — "I don't have anything further
to suggest right now") from one that wasn't (the older generic redirect),
since the two situations call for different lines.

### Fixed bug: the "already added" nudge presupposed a readback that wasn't reachable yet

Same stuck-loop class of bug, different tool: when `resolve_order_items` gets
called repeatedly for items that are already fully resolved and in the cart
— the model double-checking, not a real problem — `buildForcedClarification`
returned a fixed nudge ("would you like to hear the order summary to
confirm, or add anything else?"), regardless of whether `crossSellAttempted`
was true yet. Live calls showed the broken case: a retailer who places their
first items right after asking "what do you have" (never having signaled
"done adding items," so Rule 19's mandatory cross-sell attempt hasn't fired)
hit this exact nudge — but `generate_readback` itself still refuses until
that attempt happens, so "would you like the summary" was offering a step
the model couldn't actually take. A retailer saying "yes" to it just sent
the model into another block it then had to recover from, instead of
smoothly reaching readback. Fixed by having `buildForcedClarification` take
`crossSellAttempted` as an argument and ask about adding anything else
instead when it's still false — that phrasing maps cleanly onto Rule 19's
own trigger ("retailer signals they're done adding items"), so an
affirmative answer correctly leads into cross-sell next rather than a
second stuck loop. The original wording is kept, unchanged, for the case
where `crossSellAttempted` is already true (readback really is one step
away then).

### Fixed bug: Devanagari-script tool arguments silently mismatched the catalog

`find_products`/`resolve_order_items` do a plain substring match against
the product catalog (`src/gateway/tools.js`'s `findProducts`), which is
stored entirely in Latin script (brand, product name, pack size). Their
tool descriptions originally told the model to pass "the retailer's own
words" for the `query` argument — words the model usually generates in
Hindi/Devanagari script when the call itself is in Hindi, since that's the
natural way to write Hindi. A Devanagari query doesn't fail cleanly against
a Latin-script catalog: none of its characters substring-match any product
field, but short leftover numeral terms (e.g. "1" in "सफोला गोल्ड 1
लीटर") can still coincidentally match unrelated products on their own,
since the scorer treats every matching term as a positive signal regardless
of script. Live calls showed the result: a query like "सफोला एडिबल ऑयल 1
लीटर" scored two products — by shared digit alone, not by brand or name —
and came back looking like a legitimate "ambiguous" result for the wrong
reason, instead of a clean failure the model could recognize and recover
from. Fixed by requiring `query` to always be an English/Latin-script
transliteration (sound, not meaning) in both tools' descriptions
(`src/gateway/schema.js`) and the rulebook (Rule 6a, `src/orchestrator/
prompts.js`) — verified live: the same retailer phrase now resolves to the
correct genuine ambiguity (Saffola Gold vs. Saffola Active, both real 1
litre SKUs) instead of a spurious digit-coincidence match. This only
affects tool arguments — spoken replies to the retailer are unaffected and
stay in whatever natural, colloquial language/script the call is using.

This refusal is deliberately returned as a normal tool result, not a thrown
error: the gateway's generic tool-error path increments
`consecutiveToolErrors`, which forces an escalation at 2 — exactly the
wrong consequence for a sales nudge the model just needs to be redirected
on, not an actual failure.

### Rule 20/20a is mostly a backstop now, not the primary mechanism

Rules 20 and 20a describe what the *model* must do if it ever sees
`confirmed: true` — but per the exception-handling section's #3 above, the
common "retailer says yes" path now never reaches the model at all; the
harness calls `create_order` directly. These rules still matter for the two
cases that genuinely do reach the model: the deterministic short-circuit's
own fallback (when `createOrder()` throws, e.g. stock drift, and the turn
falls through to the model with `confirmed: true` already set), and any
other way `confirmed` could end up true without going through that exact
branch. Two real bugs motivated Rule 20a specifically, both fixed the same
day they were found by live-testing a real conversation transcript:

1. **`generate_readback` was silently undoing a real order.** It
   unconditionally reset `confirmed: false` on every call, including a
   redundant call the model sometimes made *after* `create_order` had
   already succeeded — so a genuinely placed order (correctly in the
   `orders` table, correct total) left `orderState.confirmed` back at
   `false`, and the UI panel was stuck reading "awaiting confirmation"
   forever after, even though the order was real. Fixed in
   `generateReadback()` (`src/gateway/tools.js`): it's now a no-op on
   `confirmed`/`confirmationRequested` once `orderState.orderPlaced` is
   true — a stray post-order call can't re-open a settled confirmation.
2. **A stuck model got escalated instead of just told its own order
   succeeded.** If the model called `generate_readback` repeatedly after
   `create_order` already succeeded (observed live, 13+ extra calls, same
   result each time), the harness's loop-budget exhaustion used to force a
   generic human-handoff message — technically safe, but confusing and
   wrong: nothing was actually broken, the order had already gone through.
   `src/orchestrator/llmClient.js` now tracks the last successful
   `create_order` result and, whenever a forced exit would otherwise fire
   while `orderPlaced` is true, replies with the real Rule-24-shaped success
   message (`orderSuccessText()`) instead of escalating or echoing stale
   pre-order readback text.

## Explicit negatives (anti-patterns the model is told never to do)

Every rule below is a `never`/`don't` in the live `RULEBOOK` text, not an
inferred summary. Grouped by the failure mode each one was written to
prevent, with the rule number(s) it comes from:

**Inventing facts instead of using tool data**
- Never invent or guess a SKU ID — always resolve via `find_products`/`resolvedProducts` first. (Rule 6)
- Never use your own general/external knowledge of Marico's real products, brands, pack sizes, or prices, even to fill in a detail or answer "what's available". (Rule 11)
- Never state or accept a quantity greater than the available stock `check_stock`/`validate_quantity`/`resolve_order_items` returned. (Rule 15)
- Never invent or recompute a price — always use the value the tools gave. (Rule 16)
- Never restate `create_order`'s order ID/lines/total from memory or phrase the confirmation loosely — the one-shot shape in the prompt is fixed for a reason (it's what lands in the call record). (Rule 24)
- Never invent a quantity for a generically-accepted pitch — ask, don't guess. Never invent the query for an accepted recommendation pick — use its own `productName`+`packSize` verbatim. (Rules 13–14)

**Guessing instead of asking when something is genuinely ambiguous**
- Never pick a "most likely" SKU/pack size/quantity when the retailer's meaning is ambiguous — ask a direct clarifying question first. (Rule 12)
- Never keep re-calling `find_products`/`check_stock` on multiple candidates hoping one resolves itself — that's a model confusion loop, not retailer ambiguity. (Rules 6, 13)
- Never reword a product name to try to fix a quantity/stock/MOQ problem (`below_moq`/`exceeds_stock`/`unit_mismatch`/`invalid_quantity`) — report the specific number instead; rewording never fixes a quantity problem. (Rule 8)
- Never read back or confirm a cart line against stale stock once `stockForCartLines` shows it's moved — flag it first. (Rule 26)
- Never average, combine, or keep both values when the retailer corrects something — the correction fully replaces what it contrasts with. (Rule 27)

**Bypassing a validation/commit step with a shortcut**
- Never call the same tool with the same arguments again within a turn — reuse the earlier result. (Rules 4–5)
- Never call `find_products`/`check_stock`/`upsert_order_line` one item at a time when `resolve_order_items` applies — that per-item loop is the literal mechanism behind several stalls this build. (Rule 7)
- Never describe, list, or mention a product straight from `get_recommendation_candidates`'s raw result — it must pass through `offer_recommendations` and come back `accepted` first; narrating the raw candidate pool "because it feels like the natural way to answer" is explicitly called out and forbidden. (Rule 17)
- Never offer more than 3 recommendation picks per call (also enforced in code, in `offerRecommendations`). (Rules 17–18)
- Never call `create_order` again in the same turn after a `not_confirmed` result — the retailer's confirmation can only arrive as their next message. (Rule 21)
- Never let a pending confirmation drop silently, and never treat an unrelated answer as having resolved it either way. (Rule 22)

**Leaking information outside what's confirmed/needed**
- While `identityVerified` is `false`, never act on or mention *anything* from the retailer profile — no brand, no product, no "stock ke baare mein baat karni thi" — the opening turn is a bare greeting and a plain yes/no, nothing else. (Rule 1)
- Never ask for identity again once `identityVerified` is already `true` — no mobile number, retailer code, OTP, or re-verification, even after a language switch or many turns later. (Rule 2)
- Never ask the retailer for a mobile number, retailer code, account number, or any other credential at all — this is an outbound call (Marico already dialed them), so that inbound/support pattern never applies here. (Rule 2)
- Never state the retailer's segment, estimated monthly sales, or typical order value to the retailer — those are internal figures for the model's own judgment only (e.g. whether a bigger pack fits their scale). (Rule 28)

**Being pushy or over-pitching**
- Don't pad a recommendation shortlist out to 3 picks for its own sake — fewer or none is a fine outcome if nothing genuinely fits this retailer. (Rule 18)
- Don't let a call reach its first readback having never attempted the mandatory one-time pre-readback cross-sell check — "genuinely nothing fits" is fine, but only after actually checking. (Rule 19)

Several of these negatives map directly onto a concrete fix earlier in this
build: the "never list it as available / never go silent and change the
subject / never substitute a similar-sounding guess" rule exists because an
earlier version of the agent did exactly that when `find_products` came back
empty, and the "never read back against stale stock" rule exists because
`stockForCartLines` was added specifically to make that check possible (it
wasn't previously available to the model at all).

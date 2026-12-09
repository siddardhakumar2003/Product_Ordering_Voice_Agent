# Business Impact Assessment (Deliverable D)

How this solution could improve each of the six named metrics — each claim
is tied to a specific mechanism already built, not a generic aspiration.

## Retailer engagement

The agent doesn't open with a blank "what would you like to order" — it
proactively checks purchase history and pitches a specific, relevant item
near the start of the call (`src/orchestrator/prompts.js`'s proactive-pitch
rule, backed by `get_purchase_history`/`get_recommendation_candidates`). That's a
materially different experience from either a generic cold call or a human
telecaller working through a list without the retailer's history open in
front of them. Code-switching naturally between Hindi and English mid-call
(CS05) and matching the retailer's actual preferred language from the first
turn also removes the single biggest friction point in a telecalling
program at this scale — a human calling team covering 10 languages well is
an unrealistic ask; a single agent configuration doing it consistently is
not.

## Calling productivity

A human telecaller can engage a limited number of retailers per day,
sequentially, one call at a time. This agent's calls are not bound by a
single person's hours or attention — the per-call state model
(`OrderState` in an isolated `Map`, `src/orchestrator/state.js`) is already
built to run many calls concurrently across processes (see the scaling
section in `architecture.md`). Within each call, the small/large tier split
(`src/orchestrator/router.js`) also keeps the common case (greetings,
confirmations, simple reorders) fast and cheap, so the system isn't paying
large-model latency on every single turn — call-handling throughput isn't
bottlenecked on the hardest turns.

## Order conversion

Three mechanisms work together here. First, the proactive replenishment
pitch (`isDueForReplenishment()`) surfaces items the retailer is statistically
due to reorder but might not have thought to ask for — an order that would
otherwise simply not happen this cycle. Second, the deterministic
confirmation gate (readback → explicit yes → `create_order`,
`src/gateway/validators.js`'s `canCreateOrder`) means a call that reaches
the end of a conversation reliably converts to a structured order rather
than a conversation that trails off ambiguously — and the "yes" itself is
handled as code, not model output: `src/orchestrator/turnLoop.js` calls
`create_order` directly the moment a plain yes is detected, so a real
retailer confirmation can't be lost to the model looping, mishandling a
tool call, or narrating a plausible-sounding reply instead of actually
placing the order. Third, graceful escalation
(`escalate_to_human`/`request_callback`) for anything the agent genuinely
can't resolve converts what would otherwise be a lost call into a scheduled
follow-up instead of a dead end.

## Average order value

Two distinct levers, both ultimately the model's judgment call but both
capped and validated in code: cross-sell (a different, relevant product)
and upsell (a bigger pack of the *same* product line the retailer's
already ordering, surfaced via `getUpsellSibling()`'s
`isUpsellSiblingOfContext` flag) are offered through `offer_recommendations`,
capped at 3 accepted picks per call (`MAX_RECOMMENDATION_OFFERS`,
`src/gateway/tools.js`) so it stays non-pushy regardless of how many the
model proposes (CS14's pass criteria). This isn't left to chance on whether
the model remembers to raise it: `generate_readback` itself refuses to run,
on a call's first attempt, until a recommendation attempt has actually
happened (`orderState.crossSellAttempted`, enforced in
`src/gateway/schema.js`) — so every order that reaches a readback has
genuinely had its cross-sell/upsell opportunity checked first, not just
whichever calls happened to remember to ask. `suggestQuantity()` also
anchors the
suggested quantity to the retailer's own historical pace rather than a flat
default, so a reorder pitch is sized realistically rather than
under-suggested.

## Assortment penetration

Every candidate `get_recommendation_candidates` returns carries an
`everOrderedByThisRetailer` flag and a popularity count ("stocked by N of
the other retailers") specifically so the model can introduce something
genuinely new to this retailer when nothing in their own history is a
natural fit, grounded in "other retailers already trust this" rather than
an arbitrary pitch — labeled `pitchType: "new_product"` when it does.
Combined with the cross-sell signals above (which by definition suggest
products *outside* what the retailer already buys), this is a direct,
repeatable mechanism for widening the basket over time, not a one-off.

## Cost per order

The tiered LLM routing is the primary lever — most of a call's turns are
cheap, and only genuinely hard turns pay for the larger, more careful model.
Beyond the model-cost axis, the structural cost advantage is that this
channel doesn't require proportional headcount growth as call volume
grows — the same deterministic business-rule layer
(`src/gateway/tools.js`/`validators.js`) that keeps every order safe also
means the system doesn't need a human reviewing every order for basic
correctness (stock, MOQ, unit, price) before it's placed, only the cases
that are genuinely escalated.

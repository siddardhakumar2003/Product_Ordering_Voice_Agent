# Future Roadmap: Prototype → Production (Deliverable E)

What would actually be required to move this from a working prototype to a
production-ready solution for Marico, organized by what's already a known,
named gap in this build versus what's entirely new scope.

## Already-identified gaps in this prototype (fix first — cheapest, highest-confidence wins)

- **No deterministic branch for a negative identity response** — every other
  "no" in the system short-circuits or is at least a named routing trigger;
  "no, wrong number" at the opening identity check currently isn't
  (`docs/business_logic.md`'s exception-handling section). Small, contained
  fix.
- **"When to call a retailer" has no scheduler** — the data fields
  (`do_not_call_flag`, `preferred_calling_window`) exist and are loaded, but
  nothing reads them to decide which retailers are callable *right now*
  (`docs/business_logic.md`). Needs a `getCallableRetailers()` function and,
  eventually, a real outbound-dialing scheduler.
- **Quantity arithmetic for colloquial phrases isn't independently
  verified.** The gateway checks that a stated unit is *consistent* with the
  product (`unitMatches()` in `src/gateway/validators.js`), but doesn't
  cross-check that "ek dozen" was actually converted to 12 rather than some
  other number — that arithmetic currently rests entirely on the LLM's own
  correctness. A small canonical-quantity lookup table, cross-checked
  server-side, would close this.
- **Groq's large-tier model's redundant tool-calling under load** is a
  verified, persistent trait that prompting and tool-result-level correction
  both failed to fully suppress in general. It's a latency/cost problem, not
  a correctness one (the duplicate-call cache guarantees consistent
  results), but worth tracking against whichever production model is
  ultimately chosen — it may not recur with a different provider/model. One
  specific, previously-correctness-risking instance of this is now closed
  rather than just mitigated: a stuck `generate_readback` loop used to risk
  a confusing forced escalation after an order had *already* been placed
  successfully (`src/orchestrator/llmClient.js` now reports the real
  success instead), and the single highest-stakes step in the whole call —
  "retailer said yes, place the order" — no longer depends on the model
  reliably finishing a tool-calling sequence at all (`turnLoop.js` does it
  directly; see `docs/business_logic.md`'s exception-handling section #3).
  The general redundancy trait itself remains open.

## Telephony and compliance

- Real outbound calling requires an approved, consent-based telephony
  integration (the challenge brief is explicit that this prototype must
  simulate it) — a CPaaS/telephony API layer sits in front of the existing
  voice pipeline without changing the orchestrator underneath it.
- India-specific outbound-calling compliance (TRAI/DND registry checks,
  consent capture, call-time-window regulations) needs to be designed in at
  the scheduling layer referenced above, not bolted on afterward.
- Retailer contact data (phone numbers, not the synthetic `contact_id` this
  prototype uses) is PII and needs the handling/retention policy that
  implies — access-controlled, not just "a column in a table."

## Model and voice infrastructure at production throughput

- Move off free-tier Groq/Gemini to contracted throughput — this isn't
  optional at scale; see `docs/architecture.md`'s scaling section for the
  concrete evidence (this session's own testing exhausted both providers'
  free-tier quotas in a single day of *testing*, not production load).
- Sarvam STT/TTS likewise need a production throughput/SLA agreement, or a
  validated fallback path actually exercised under load, not just present
  behind an interface.
- Load-test the full voice round trip (STT + LLM tool loop + TTS) at
  realistic concurrency before committing to a specific infrastructure
  shape — the two-tier routing split and the `OrderState`-in-Redis move
  (`architecture.md`) are the two biggest levers, but the actual numbers
  should drive the final shape, not assumption.

## Data and integration

- `createOrder()`'s structured order record (`src/gateway/tools.js`) needs
  a real contract with a distributor's actual order management system —
  this prototype writes to a local `orders`/`order_lines` table as the
  stand-in for that integration.
- Move from the seeded-once SQLite snapshot to a live sync with Marico's
  actual retailer/product/inventory/purchase-history systems — stock and
  pricing data in particular needs to be live, not seeded once per demo.
- The optional RAG layer (`docs/architecture.md`) for scheme/policy/
  product-spec questions becomes genuinely necessary once retailers can ask
  about real, changing Marico content — it's explicitly *not* needed for
  this prototype's structured-data-only scope.

## Quality, observability, and iteration

- An actual human-escalation handoff workflow — right now `escalate_to_human`/
  `request_callback` write a row to an `escalations`/`callbacks` table;
  production needs a real queue, staffing, and SLA behind that row.
- Observability: per-call tier distribution, tool-call failure rates,
  escalation reasons, and conversion outcomes need to be tracked
  continuously (today's scenario scripts are the manual, pre-launch version
  of this) to know whether the business-impact claims in
  `docs/business_impact.md` are actually holding up in production.
- A/B framework for prompt and business-rule changes — this prototype
  iterated prompt rules based on live scenario-test failures found during
  this build; production needs that same feedback loop running continuously
  against real call outcomes, not one-off manual test runs.
- The optional Kaggle-trained router classifier (small/large/human tier,
  scoped in the original implementation plan) is a legitimate next step for
  the router once there's enough real call-transcript volume to train it on
  — the hard-coded rule router remains the safe fallback either way, since
  its output can only ever escalate the classifier's prediction upward,
  never downward.

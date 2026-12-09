# DESIGN: the Copperline router

The router is a Pi extension that picks a model and a reasoning effort for each LLM call and for each delegated sub-task. A readable policy ([policy/router-policy.yaml](policy/router-policy.yaml)) makes every decision. A swappable engine only gives advice. Every switch is priced against the warm cache before it happens, and every decision is written to a JSONL trace.

Starting assumption: routing adds nothing. Configuration A (pinned strong model) is the baseline that has to be beaten. RESULTS.md reports the comparison, whichever way it comes out.

## Platform (pinned and checked)

| Item | Version | How it was checked |
|---|---|---|
| Pi | `@earendil-works/pi-coding-agent@1.8.0` (latest on npm, 9 Dec 2026) | Installed in Dockerfile; types and docs read from the 1.8.0 package; plugin typechecks against it (`npm run typecheck`) |
| Harbor | `harbor==0.28.0` (PyPI) | Pi adapter source read: `harbor/agents/installed/pi.py` |
| Harbor agent adapter | `eval.harbor.routed_pi:RoutedPi`, a subclass of Harbor's `harbor.agents.installed.pi.Pi` that only adds an install step | See [eval/harbor/routed_pi.py](eval/harbor/routed_pi.py) |

Harbor runs Pi as `pi --print --mode json --session-dir <logs>/pi/sessions --provider P --model M`. Pi auto-discovers `~/.pi/agent/extensions/*`, so `RoutedPi` copies the plugin there and changes nothing else. Proof of loading: on `session_start` the plugin writes a `loaded` event (Pi version, plugin version, engine, policy hash) to `<logs>/pi/router-traces/events.jsonl`, which Harbor copies out with the trial. `eval/analyze.py` counts these per run.

### Does a model change made during a run take effect at the next LLM call?

There are two mechanisms, tested separately:

1. **Virtual model (what the router uses).** Pi 1.8.0 calls `route(request, ctx)` before every request made with a virtual model, with `reason` set to `user`, `continuation` (after tool results), `retry` or `direct` (Pi's own requests, such as compaction summaries). So by construction a decision applies to the call it is made for. Each assistant message records the physical model that answered (`provider`, `model`, `thinkingLevel`), and the router's `message_end` handler checks that against the decision. [test/wiring.test.ts](plugin/test/wiring.test.ts) checks the wiring offline. The live check is the `actual.model` field of every trace record in the Harbor runs.
2. **`pi.setModel()` mid-run (what `/route off` uses).** [eval/platform/setmodel-probe.ts](eval/platform/setmodel-probe.ts) calls `pi.setModel` inside a `tool_result` handler while the agent is running, then logs which model answered each later call. **Status: written, not yet run.** It needs a container with an OpenRouter key. The result and the command used go here: _pending_.

## Architecture

```
          ┌──────────── Pi 1.8.0 (unchanged loop, tools, context) ────────────┐
request → │ virtual model openrouter/copperline/auto ── route() ──┐           │
          └───────────────────────────────────────────────────────│───────────┘
                                                                  ▼
   features.ts  ── session signals from the transcript ──►  engine (advice)
                                                                  │  {tier, effort, confidence}
   policy.ts  ◄─────────── router-policy.yaml ─────────────────────┘
      │  floors ▸ step up/down ▸ ceiling ▸ latency ▸ no-switch ▸ floors again
      │  pricing.ts: stay vs switch estimate for any change
      ▼
   {physical model, thinking level, state}  →  Pi sends the request
   message_end → actual usage attached → trace.ts → decisions.jsonl
```

| File | Role |
|---|---|
| [plugin/src/index.ts](plugin/src/index.ts) | Pi wiring: virtual model, `/route`, receipt, traces, compaction hook |
| [plugin/src/policy.ts](plugin/src/policy.ts) | Loads and validates the policy; `decide()`; floors. Pure. |
| [plugin/src/engines/index.ts](plugin/src/engines/index.ts) | Engines `rules` and `logreg`, picked with `ROUTER_ENGINE` |
| [plugin/src/features.ts](plugin/src/features.ts) | Session signals from tool calls, tool results and usage. Pure. |
| [plugin/src/pricing.ts](plugin/src/pricing.ts) | Stay vs switch estimate. Pure. |
| [plugin/src/subtask.ts](plugin/src/subtask.ts) | `delegate_subtask` tool: a child Pi with a written spec |
| [plugin/src/trace.ts](plugin/src/trace.ts), [explain.ts](plugin/src/explain.ts) | JSONL records; plain-words `/route` output and receipt |

### Policy is separate from the engine

The engine returns `{tier, effort, confidence, rationale}`. The policy applies these steps in order:

1. Engine advice, only above `engine_min_confidence`.
2. A step down needs a clean streak and passing tests.
3. A step up happens on session signals.
4. The cost ceiling.
5. The latency target.
6. The no-switch guards: hysteresis, warm cache, and payback.
7. The floors, applied last.

Floors come from paths the agent read, edited or ran commands against, plus paths named in the task. These sources can only **raise** a floor, and a floor only ever rises within a task (`computeFloor` is monotonic). The engine's answer is never used to lower a floor. Tests: `floor: touching payments/ ...`, `injected task text cannot lower the floor`.

### Two engines, swappable without touching the policy

* `rules`: hand-written thresholds over session features. No LLM.
* `logreg`: logistic regression over 11 session features (see `featureVector`), with weights in [weights.json](plugin/src/engines/weights.json). No LLM. **The weights shipped now are hand-set priors marked `UNTRAINED`.** `eval/train_logreg.py` (to be written) refits them on tuning-run traces. Labels come from tuning tasks that B failed and A passed, not from difficulty labels.
* Jev was not used. It is optional in the brief, and the plugin needs no hosted decision model.

The engine is chosen by the `ROUTER_ENGINE` env var (Harbor: `--ae ROUTER_ENGINE=logreg`). The policy file does not name it, and its hash stays the same when the engine changes.

## Pricing every switch

`estimateSwitch` (pricing.ts) runs whenever the policy's target differs from the current choice, and its result is logged in `estimate`:

* **Prefix**: the last call's `input + cacheRead + cacheWrite + output`, which is what gets resent.
* **Warm cache**: time since the last call is under the vendor's cache lifetime (policy `cache.lifetime_seconds`), and no compaction has happened since.
* **Stay**: `prefix × cacheRead + new × writeRate + out × output` when warm, and `(prefix+new) × writeRate + out × output` when cold.
* **Switch**: `(prefix+new) × writeRate(candidate) + out × output(candidate)`. The cache is rebuilt, unless the candidate is the same model at a different effort and the vendor keeps the cache across that change.
* **Prices**: the pool is free OpenRouter models (catalog price $0), so every price comes from [policy/reference-prices.json](policy/reference-prices.json), which holds the paid twin's list price. Without that file every estimate would be $0 and the ceiling would never fire. Traces record `costUsd` (billed, $0) and `listCostUsd`.
* **writeRate** is the catalog `cacheWrite` (Anthropic: 1.25× input) or, when the catalog says 0, the input price (OpenAI-style automatic caching with no write premium).
* **Payback**: the premium divided by the steady-state saving per call. A downward switch is refused if payback is longer than `pay_back_within_calls`.

The brief's worked example is a unit test: a warm 60k-token prefix, a frontier model, and a candidate at one fifth of its price. Staying costs $0.015 and switching costs $0.075, five times more. When the cache is cold, the switch is the cheaper move.

After each call, the record's `actual` holds the provider-reported `input`, `cacheRead`, `cacheWrite`, `output` and cost, so the estimate can be checked. `analyze.py` reports the median of actual minus estimated cost for priced switches.

**Effort vs model.** By default the policy steps up through effort first (`step_up.order: [effort, model]`), but only where `effort_change_keeps_cache` is true for the vendor. Assumptions to verify from traces:
* Anthropic: changing thinking parameters invalidates cached message blocks, so it is set to `false`.
* OpenAI: reasoning effort is not part of the cached prompt prefix, so it is set to `true`.

The check: across effort-only changes, compare `actual.cacheRead` with the prefix.

## Two levels of routing, and what each costs

| Level | When | Context the work gets | Cost to switch |
|---|---|---|---|
| **Per call** (virtual model) | Before every LLM call | Pi's own context, unchanged: system prompt, tools, full history or the compacted history. The plugin does not rewrite requests. | On a warm cache, a model change rebuilds the whole prefix at the new model's write rate (priced above). On a cold cache (idle gap past the lifetime, after compaction), there is no switch premium. |
| **Sub-task** (`delegate_subtask` tool) | When the agent delegates bounded work | Only a written spec (goal, known facts, files, acceptance check, constraints) plus Pi's default system prompt and tools. Same working directory. `--no-extensions`, so no nested routing. | The cache is cold on any model, so choosing a cheaper model costs no extra premium. The parent pays the tokens of the spec and the report. The child may re-read files the parent already read. |

The spec has required fields so the child does not have to rediscover what the parent knew. `known_facts` covers root cause, relevant functions, commands that work, and dead ends. `acceptance` is the exact check to run. Floors apply to the files the spec names. The sub-task tool is adapted from Pi's `examples/extensions/subagent` (single mode only).

## Context integrity

* **Thinking blocks**: after a model switch, Pi replays the conversation as it does after a manual `/model` change, and the new model does not get the old model's thinking blocks or signatures. A switch therefore loses the reasoning trail but not the visible messages and tool results. Retries stay on the failed model (`retry:same`) to keep cache and signatures valid, unless the error is a context overflow or overload.
* **Tool and reasoning formats** differ by provider (Anthropic messages vs OpenAI-compatible via OpenRouter). Pi converts them. The router never edits the payload.
* **Compaction**: Pi summarizes old messages once the context passes `contextWindow − reserveTokens` and rebuilds the context from the summary plus recent messages. Summary requests disable cache writes. The router treats a compaction as a cache reset: `session_compact` sets `compactedSinceLastCall`, the next estimate is priced cold, and compaction requests (`reason: direct`) go to the `housekeeping` tier.
* **Assembling context**: only sub-task specs. The plugin does not use `context`, `context_with_system` or `before_provider_request`, because any byte changed near the front of a request is a cache miss.

## Signals from the run

These are computed from tool calls and tool results, never from free text:

* failed shell commands in a row
* test runs still failing after an edit (test commands detected by pattern)
* edits to the same file in the last 10 tool calls
* calls without progress (no successful edit and no passing test)
* the error rate of the last 10 tool results

**Step up**: any one signal over its threshold. **Step down**: `after_clean_calls` clean calls, plus a passing last test run, plus payback within `pay_back_within_calls`, and never onto a cold cache while a warm prefix of more than `keep_warm_cache_above_tokens` exists.

## Visibility and control

* **Short record**: each call sets a status line `router: #12 stay mid·medium — no_switch:warm_cache [est ...]`.
* **`/route [n]`**: the latest n decisions in plain words: what happened, which rule fired, the engine's view, floors, estimated vs actual cost.
* **Receipt** (`agent_settled`): model mix, cost, cache hit rate, and the estimated cost of the same tokens pinned to configuration A's model, labelled as an ESTIMATE. It is printed and appended to `receipts.jsonl`.
* **Off switch**: `/route off` (or `--router-off`, or `ROUTER_OFF=1`) runs `pi.setModel` to pin configuration A's model and effort. `/route on` restores the virtual model.

## Traces

`decisions.jsonl` holds one record per decision (schema `copperline-router/decision@1`): engine name, inputs (all features) and output; policy rule, trail and floor; from and to; estimate; actual usage; outcome. The live record carries `outcome: null`. [eval/attach_outcomes.py](eval/attach_outcomes.py) fills it from Harbor's verifier result. [eval/replay_policy.ts](eval/replay_policy.ts) re-runs a changed policy over recorded decisions and reports which ones would change.

## Known limits

* Free endpoints may not support prompt caching at all; then `cacheRead` stays 0 and every estimate is effectively "cold". The traces will show which.
* Free-tier rate limits (20/min) cause 429 retries that inflate wall-clock time equally for A, B and Best.

* The token estimate for new content is characters ÷ 4.
* The receipt's "pinned" estimate re-prices the same tokens, but a pinned run would take a different path.
* Replay does not re-simulate trajectories.
* Paths inside bash commands are extracted by pattern, so it can miss some.
* The test-pass/fail patterns are heuristics.

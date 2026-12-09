# Copperline router for Pi

A model router you can read and switch off, for the Pi coding agent (`@earendil-works/pi-coding-agent@1.8.0`). For each LLM call, and for each delegated sub-task, it chooses a model and a reasoning effort:

* A readable policy ([policy/router-policy.yaml](policy/router-policy.yaml)) makes every decision. Engines only give advice.
* Two engines are included, and neither calls an LLM: `rules` and `logreg`.
* Every switch is priced against the warm prompt cache before it happens.
* Every decision is logged to JSONL with estimated and actual cost.
* `/route` explains decisions in plain words, a receipt prints at the end of each task, and `/route off` pins one model.

Design: [DESIGN.md](DESIGN.md) · Policy: [POLICY.md](POLICY.md) · Results: [RESULTS.md](RESULTS.md) · Held-out ids: [HELDOUT.md](HELDOUT.md)

## How it works

![How the Pi router picks a model, call by call](docs/router-flow.png)

Read it by number: (1) the task reaches Pi; (2) before every LLM call Pi asks the router; (3) it reads session signals; (4) an engine advises; (5) the policy decides; (6) the switch is priced against the warm cache; (7) Pi calls the chosen model; (8) estimate and actual cost are logged; (9) `/route` and the receipt explain it. Sub-tasks (S) go to a fresh child Pi with a written spec. Source: [docs/router-flow.html](docs/router-flow.html).

## Quick start (in a container only)

Pi has no permission prompts, and extensions run with full access. Run it only in a container, never on a machine that holds your credentials.

```bash
docker build -t copperline-pi .
docker run --rm -it -e OPENROUTER_API_KEY -v "$PWD/scratch:/workspace" copperline-pi \
  pi --provider openrouter --model copperline/auto
```

Inside Pi:

| Command | Effect |
|---|---|
| `/route` or `/route 10` | Explains the latest decisions |
| `/route receipt` | Shows cost, model mix, cache hit rate, and the pinned-A estimate |
| `/route off` | Pins configuration A's model (one model, no routing) |
| `/route on` | Resumes routing |

Choose the engine with `ROUTER_ENGINE=rules|logreg`. Traces go to `$ROUTER_TRACE_DIR`, or by default to `router-traces/` next to Pi's session directory.

## Develop and test (no Pi process, no network)

```bash
cd plugin && npm install --ignore-scripts && npm test && npm run typecheck
```

There are 19 tests covering policy floors, step up and down, hysteresis, the ceiling, the brief's cache-pricing example, signal extraction, both engines, prompt-injection floors, and the full extension wiring against a fake Pi API.

## Evaluate (SWE-rebench via Harbor 0.28.0)

```bash
pip install harbor==0.28.0
export OPENROUTER_API_KEY=...
eval/run_configs.sh tuning eval/tuning_ids.txt     # tune here; never reported
eval/run_configs.sh heldout HELDOUT.md             # A, B, Best on the shared ids
python3 eval/attach_outcomes.py runs/heldout/Best
python3 eval/analyze.py runs/heldout --heldout HELDOUT.md
```

* **A**: stock Harbor `pi` agent pinned to the strongest model.
* **B**: stock Harbor `pi` agent pinned to the cheapest model.
* **Best**: `eval.harbor.routed_pi:RoutedPi`, which is Harbor's Pi adapter plus an install step that adds this plugin, with model `openrouter/copperline/auto`.

Model pool: **free OpenRouter models only** (they bill $0):

| Tier | Model | List price of the paid twin, used for routing and reporting |
|---|---|---|
| strong (A) | `nvidia/nemotron-3-ultra-550b-a55b:free` | $0.50 in / $2.15 out per M |
| mid | `google/gemma-4-31b-it:free` | $0.20 / $0.40 |
| cheap (B) | `google/gemma-4-26b-a4b-it:free` | $0.09 / $0.30 |

That is two vendors (NVIDIA, Google), with a 5.6× input and 7.2× output spread **at list price**. Because every model is free, the brief's "3× per token" pool rule and its "cost at the prices you paid" can only be met at list price. [policy/reference-prices.json](policy/reference-prices.json) records those prices. RESULTS reports list-price cost and the amount actually billed ($0) side by side.

Free-tier limits (OpenRouter, checked 9 Dec 2026):
* 20 requests per minute.
* 50 requests per day, or 1000 per day once $10 of credits has been bought.

A SWE-rebench task can take 50–150 calls, so held-out runs realistically need the $10 credit purchase, and `run_configs.sh` runs one trial at a time. Free endpoints may log prompts: fine for public SWE-rebench repositories, never for Copperline's own code.

## Credits, and exactly what is ours

| Part | Origin |
|---|---|
| `plugin/src/policy.ts`, `features.ts`, `pricing.ts`, `engines/`, `trace.ts`, `explain.ts`, `index.ts` | Ours |
| `plugin/src/subtask.ts` | Ours. The child-process spawning and JSON-event parsing follow Pi's `examples/extensions/subagent/index.ts` (Pi 1.8.0, single mode only). The spec format and routing are ours. |
| Virtual-model routing pattern | Pi's `docs/virtual-models.md` and `examples/extensions/jev-router.ts`. No code copied; our `route()` is our own. |
| `eval/harbor/routed_pi.py` | Ours. Subclasses Harbor 0.28.0's `harbor.agents.installed.pi.Pi` and adds only an install step. |
| `eval/*.py`, `eval/*.ts`, `eval/platform/*` | Ours |
| `pi-jev-router` 0.5.0 | Downloaded, not used or forked |
| Runtime dependency `yaml@2.9.0` | The exact version Pi 1.8.0 already ships as a dependency. No new third-party code enters the Pi process. |

Prior work: we found nothing open, as of 9 Dec 2026, that combines all of the following: runs inside Pi, prices each switch against the warm cache, separates policy from engine, routes below the session level, explains itself, and reports held-out savings. Pi's own `jev-router.ts` example routes once per phase with a hosted classifier.

Code was written with an AI coding agent (Claude Code). Every claim in these documents is meant to be checkable against the code, the tests or the committed run files. Where something has not been run yet, it says so.

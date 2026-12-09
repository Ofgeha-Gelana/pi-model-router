# POLICY

The policy is one file: [policy/router-policy.yaml](policy/router-policy.yaml). It is written for someone at Copperline who does not read code. Every setting has a plain-English comment above it. This page explains how it is used and how it changes.

## What the policy controls

| Section | Meaning |
|---|---|
| `tiers` | The only models the router may use: cheap, mid, strong |
| `efforts` | Reasoning effort levels it may choose |
| `start` | Where a new task starts |
| `pinned_when_off` | What `/route off` returns Pi to (configuration A) |
| `cost_ceiling_per_task_usd` | Spending cap per task |
| `latency_target_seconds_per_call` | Lower effort if calls are slower than this |
| `sensitive_paths` | Minimum tier and effort when matching files are involved (payments/, auth/, …) |
| `step_up` | Session signals that move work to more effort, then a stronger model |
| `step_down` | Evidence needed before moving to a cheaper model |
| `no_switch` | When not to switch at all |
| `subtasks` | Model for delegated sub-tasks |
| `housekeeping` | Model for Pi's own requests (compaction summaries) |
| `reference_prices_file` | List prices used for free models, which bill $0 |
| `cache` | Cache lifetimes and whether effort changes keep the cache, per vendor |

## Guarantees the code enforces

1. **Floors win.** The floor check runs last in `decide()`, after engine advice, step-down, ceiling, latency and no-switch. Nothing can produce a choice below the floor.
2. **Text can only raise.** Paths named in the task text can raise a floor. No input lowers one within a task.
3. **The engine is advice.** Advice below `engine_min_confidence` is ignored. Advice to go cheaper is refused unless step-down is earned.
4. **The off switch is total.** `/route off` pins a single model, and no further routing happens until `/route on`.

These are covered by unit tests in [plugin/test/router.test.ts](plugin/test/router.test.ts).

## Changing the policy

The policy is treated like code: written down, versioned, and checked against cases it was not tuned on.

1. Edit the YAML and bump `version`. The plugin refuses to load an invalid file and names the bad setting.
2. Replay it against past decisions:
   `node eval/replay_policy.ts policy/router-policy.yaml runs/tuning/Best/decisions_with_outcomes.jsonl`
3. Run tuning tasks with the new version. Adopt it only if the evidence says it is better. Held-out runs are reported once and are never used for tuning.
4. Every trace record carries `policy_version` and `policy_sha256`, so each result can be traced to the exact policy that produced it.

## Version history

| Version | Date | Change | Evidence |
|---|---|---|---|
| 1 | 2026-12-09 | Initial policy (paid pool: Claude Sonnet 5.5 / GPT-5.4-mini / GPT-5-mini) | None: starting guesses |
| 2 | 2026-12-09 | Free OpenRouter models only (Nemotron-3 Ultra / Gemma-4 31B / Gemma-4 26B-A4B), priced at paid-twin list price; ceiling $1.00 at list price | None yet: budget choice, not evidence |

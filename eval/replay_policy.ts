// Replay a (changed) policy against recorded decisions, offline.
//
//   node eval/replay_policy.ts policy/router-policy.yaml runs/tuning/Best/decisions_with_outcomes.jsonl
//
// For every per-call decision it re-runs the policy on the recorded engine inputs and
// engine output, and reports how many choices change and in which tasks (with outcomes),
// so a policy edit is checked against past runs before it is committed.
// Limits: it replays decisions, not trajectories; a changed choice would have changed
// what happened next, which this cannot show.

import { readFileSync } from "node:fs";
import { decide, loadPolicy, tierRank } from "../plugin/src/policy.ts";
import type { DecisionRecord } from "../plugin/src/trace.ts";
import type { Choice, Features, Tier } from "../plugin/src/types.ts";

const [policyPath, ...files] = process.argv.slice(2);
if (!policyPath || !files.length) {
	console.error("usage: node eval/replay_policy.ts <policy.yaml> <decisions.jsonl>...");
	process.exit(2);
}
const policy = loadPolicy(policyPath);
const tierOf = (ref: string): Tier | undefined => (Object.entries(policy.tiers).find(([, r]) => r === ref)?.[0] as Tier | undefined);

let total = 0, changed = 0, up = 0, down = 0;
const byOutcome: Record<string, { total: number; changed: number }> = {};
for (const file of files) {
	for (const line of readFileSync(file, "utf8").split("\n")) {
		if (!line.trim()) continue;
		const r = JSON.parse(line) as DecisionRecord;
		if (r.level !== "call" || !r.engine.output || !r.from) continue;
		const fromTier = tierOf(r.from.model);
		const toTier = tierOf(r.to.model);
		if (!fromTier || !toTier) continue;
		const current: Choice = { tier: fromTier, effort: r.from.effort as Choice["effort"] };
		const d = decide({
			policy,
			current,
			features: r.engine.inputs as Features,
			suggestion: r.engine.output,
			floor: r.policy.floor,
			callsSinceSwitch: 99,
			effortChangeKeepsCache: true,
			estimate: () => r.estimate ?? { stayUsd: 0, switchUsd: 0, stayPerCallUsd: 0, switchPerCallUsd: 0, cacheWarm: false, candidateKeepsCache: false, prefixTokens: 0, paybackCalls: 0 },
		});
		total++;
		const o = (byOutcome[r.outcome ?? "unknown"] ??= { total: 0, changed: 0 });
		o.total++;
		if (d.choice.tier !== toTier || d.choice.effort !== r.to.effort) {
			changed++;
			o.changed++;
			if (tierRank(d.choice.tier) > tierRank(toTier)) up++;
			else if (tierRank(d.choice.tier) < tierRank(toTier)) down++;
		}
	}
}
console.log(`policy v${policy.version}: ${changed}/${total} recorded decisions would change (${up} to a stronger tier, ${down} to a cheaper tier).`);
for (const [k, v] of Object.entries(byOutcome)) console.log(`  outcome=${k}: ${v.changed}/${v.total} change`);
console.log("Note: hysteresis (min_calls_between_switches) is not replayed; it depends on the replayed trajectory.");

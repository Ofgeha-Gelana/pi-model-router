// Plain-words explanations for /route, the one-line status, and the end-of-task receipt.

import type { DecisionRecord } from "./trace.ts";

const short = (ref: string) => ref.split("/").slice(-1)[0];

const RULE_WORDS: Record<string, string> = {
	"stay:default": "nothing suggested a change, so it stayed",
	"engine:advice": "the engine's advice was accepted",
	"step_down:not_earned": "a cheaper model was suggested but not earned yet (needs a clean streak and passing tests)",
	"step_down:earned": "work was going well, so it stepped down to save money",
	"step_up:effort": "the session showed trouble, so it raised reasoning effort on the same model",
	"step_up:model": "the session showed trouble, so it moved to a stronger model",
	"ceiling:reached": "the task hit its cost ceiling, so it dropped to the cheapest model allowed",
	"latency:effort_down": "calls were slower than the latency target, so it lowered effort",
	"no_switch:too_soon": "it had switched too recently, so it held still",
	"no_switch:warm_cache": "the cache was warm on a large conversation, so switching would cost more than it saves",
	"no_switch:no_payback": "the cheaper model would not pay back the cache rebuild soon enough",
	"floor:sensitive_path": "sensitive files are involved, so the policy minimum applied",
	"subtask:spec": "a sub-task starts with a fresh context, so the cheaper model was used",
	"housekeeping": "Pi's own housekeeping request (e.g. compaction summary)",
	"retry:same": "a retry stays on the model that failed, to keep the cache",
	"retry:step_up": "the previous attempt failed on context or overload, so it moved up",
};

export function ruleWords(rule: string): string {
	return RULE_WORDS[rule] ?? rule;
}

export function oneLine(r: DecisionRecord): string {
	const to = `${short(r.to.model)}·${r.to.effort}`;
	const head = r.switched && r.from ? `${short(r.from.model)}·${r.from.effort} → ${to}` : `stay ${to}`;
	const est = r.estimate ? ` [est stay $${r.estimate.stayUsd.toFixed(4)} vs switch $${r.estimate.switchUsd.toFixed(4)}, cache ${r.estimate.cacheWarm ? "warm" : "cold"}]` : "";
	return `#${r.call_index} ${head} — ${r.policy.rule}${est}`;
}

export function explain(records: DecisionRecord[], n = 5): string {
	if (!records.length) return "The router has not made any decisions in this session yet.";
	const lines: string[] = [];
	for (const r of records.slice(-n)) {
		const to = `${short(r.to.model)} at ${r.to.effort} effort`;
		let s = r.switched && r.from ? `Call ${r.call_index}: moved from ${short(r.from.model)} (${r.from.effort}) to ${to}` : `Call ${r.call_index}: stayed on ${to}`;
		s += ` because ${ruleWords(r.policy.rule)}.`;
		if (r.engine.output) s += ` Engine ${r.engine.output.engine} said ${r.engine.output.tier}/${r.engine.output.effort} (${r.engine.output.rationale}, confidence ${r.engine.output.confidence}).`;
		if (r.policy.floor.reasons.length) s += ` Minimum ${r.policy.floor.tier}/${r.policy.floor.effort} applies: ${r.policy.floor.reasons.join("; ")}.`;
		if (r.estimate) {
			s += ` Estimated next call: $${r.estimate.stayUsd.toFixed(4)} to stay, $${r.estimate.switchUsd.toFixed(4)} to switch (cache ${r.estimate.cacheWarm ? "warm" : "cold"}, ${r.estimate.prefixTokens} tokens resent).`;
		}
		if (r.actual) {
			const hit = r.actual.cacheRead + r.actual.cacheWrite + r.actual.input;
			s += ` Actual: $${(r.actual.listCostUsd ?? r.actual.costUsd).toFixed(4)} at list price, ${r.actual.cacheRead} cached / ${r.actual.input + r.actual.cacheWrite} uncached input tokens (${hit ? Math.round((100 * r.actual.cacheRead) / hit) : 0}% cache hit).`;
		}
		lines.push(s);
	}
	return lines.join("\n");
}

export interface Receipt {
	calls: number;
	switches: number;
	modelMix: Record<string, { calls: number; costUsd: number }>;
	/** At list price (free models priced as their paid twins). */
	costUsd: number;
	/** What was actually billed. */
	paidUsd: number;
	cacheHitRate: number;
	pinnedEstimateUsd: number;
	pinnedModel: string;
	subtasks: number;
}

export function receiptText(r: Receipt): string {
	const mix = Object.entries(r.modelMix)
		.map(([m, v]) => `${short(m)} ${v.calls} calls $${v.costUsd.toFixed(4)}`)
		.join(", ");
	return [
		`Router receipt: ${r.calls} calls, ${r.switches} switches, ${r.subtasks} sub-tasks.`,
		`Model mix: ${mix || "none"}.`,
		`Cost $${r.costUsd.toFixed(4)} at list price ($${r.paidUsd.toFixed(4)} actually billed); cache hit rate ${(100 * r.cacheHitRate).toFixed(1)}%.`,
		`ESTIMATE, not measured: the same tokens pinned to ${short(r.pinnedModel)} would cost about $${r.pinnedEstimateUsd.toFixed(4)} (assumes the same token counts and cache hits; a pinned run would take a different path).`,
	].join("\n");
}

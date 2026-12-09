// Policy: loads router-policy.yaml and decides. The engine's suggestion is advice;
// this module owns allowed models, floors, ceilings, step-up/down and no-switch rules.

import { readFileSync } from "node:fs";
import { parse } from "yaml";
import type { Choice, CostEstimate, Effort, EngineSuggestion, Features, PolicyDecision, Tier } from "./types.ts";
import { EFFORTS, TIERS } from "./types.ts";

export interface SensitiveRule {
	pattern: string;
	min_tier: Tier;
	min_effort: Effort;
	why?: string;
}

export interface Policy {
	version: number;
	tiers: Record<Tier, string>;
	/** JSON file (relative to the policy file) with list prices for free models. */
	reference_prices_file?: string;
	efforts: Effort[];
	start: Choice;
	pinned_when_off: Choice;
	cost_ceiling_per_task_usd: number;
	latency_target_seconds_per_call: number;
	sensitive_paths: SensitiveRule[];
	step_up: {
		failed_commands_in_a_row: number;
		failing_test_runs_after_edit: number;
		same_file_edits_in_last_10_calls: number;
		calls_without_progress: number;
		order: ("effort" | "model")[];
	};
	step_down: { after_clean_calls: number; require_tests_passing: boolean; pay_back_within_calls: number };
	no_switch: { min_calls_between_switches: number; engine_min_confidence: number; keep_warm_cache_above_tokens: number };
	subtasks: { enabled: boolean; default: Choice; max_per_task: number };
	housekeeping: Choice;
	cache: { lifetime_seconds: Record<string, number>; effort_change_keeps_cache: Record<string, boolean> };
}

export function loadPolicy(path: string): Policy {
	const raw = parse(readFileSync(path, "utf8")) as Policy;
	validatePolicy(raw);
	return raw;
}

export function validatePolicy(p: Policy): void {
	const errs: string[] = [];
	for (const t of TIERS) if (!p.tiers?.[t]) errs.push(`tiers.${t} missing`);
	for (const e of p.efforts ?? []) if (!EFFORTS.includes(e)) errs.push(`unknown effort ${e}`);
	const checkChoice = (name: string, c?: Choice) => {
		if (!c || !TIERS.includes(c.tier) || !p.efforts.includes(c.effort)) errs.push(`${name} must name an allowed tier and effort`);
	};
	checkChoice("start", p.start);
	checkChoice("pinned_when_off", p.pinned_when_off);
	checkChoice("subtasks.default", p.subtasks?.default);
	checkChoice("housekeeping", p.housekeeping);
	for (const r of p.sensitive_paths ?? []) {
		if (!TIERS.includes(r.min_tier) || !p.efforts.includes(r.min_effort)) errs.push(`sensitive_paths ${r.pattern}: bad minimum`);
	}
	if (!(p.cost_ceiling_per_task_usd > 0)) errs.push("cost_ceiling_per_task_usd must be > 0");
	if (errs.length) throw new Error(`router-policy.yaml invalid:\n  ${errs.join("\n  ")}`);
}

// ── ordering helpers ────────────────────────────────────────────────────────
export const tierRank = (t: Tier) => TIERS.indexOf(t);
export const effortRank = (p: Policy, e: Effort) => p.efforts.indexOf(e);
const maxTier = (a: Tier, b: Tier) => (tierRank(a) >= tierRank(b) ? a : b);
const maxEffort = (p: Policy, a: Effort, b: Effort) => (effortRank(p, a) >= effortRank(p, b) ? a : b);
export const sameChoice = (a: Choice, b: Choice) => a.tier === b.tier && a.effort === b.effort;

/** Minimal glob: ** = any depth, * = within a segment. Matches anywhere in a path. */
export function globToRegExp(glob: string): RegExp {
	let re = "";
	for (let i = 0; i < glob.length; i++) {
		const c = glob[i];
		if (c === "*" && glob[i + 1] === "*") {
			re += ".*";
			i++;
			if (glob[i + 1] === "/") i++;
		} else if (c === "*") re += "[^/]*";
		else if (c === "?") re += "[^/]";
		else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
	}
	return new RegExp(`(^|/)${re.replace(/^\.\*/, "(.*/)?")}$`);
}

export function pathMatches(pattern: string, path: string): boolean {
	const norm = path.replace(/\\/g, "/").replace(/^\.\//, "");
	const rx = globToRegExp(pattern);
	// A directory pattern like **/payments/** also matches the bare directory "payments" or "payments/".
	return rx.test(norm) || rx.test(`${norm.replace(/\/$/, "")}/x`);
}

/** Floor from sensitive paths. Touched and mentioned paths can only raise it. */
export function computeFloor(p: Policy, paths: string[], prior?: Choice & { reasons: string[] }) {
	let floor: Choice & { reasons: string[] } = prior
		? { ...prior, reasons: [...prior.reasons] }
		: { tier: TIERS[0], effort: p.efforts[0], reasons: [] };
	for (const rule of p.sensitive_paths) {
		const hit = paths.find((path) => pathMatches(rule.pattern, path));
		if (!hit) continue;
		const raised = tierRank(rule.min_tier) > tierRank(floor.tier) || effortRank(p, rule.min_effort) > effortRank(p, floor.effort);
		floor = { tier: maxTier(floor.tier, rule.min_tier), effort: maxEffort(p, floor.effort, rule.min_effort), reasons: floor.reasons };
		const reason = `${rule.pattern} (${hit})${rule.why ? `: ${rule.why}` : ""}`;
		if (raised || !floor.reasons.some((r) => r.startsWith(rule.pattern))) floor.reasons.push(reason);
	}
	return floor;
}

export function clampToFloor(p: Policy, c: Choice, floor: Choice): Choice {
	return { tier: maxTier(c.tier, floor.tier), effort: maxEffort(p, clampEffort(p, c.effort), floor.effort) };
}

function clampEffort(p: Policy, e: Effort): Effort {
	if (p.efforts.includes(e)) return e;
	// Map an effort outside the allowed list to the nearest allowed one.
	const r = EFFORTS.indexOf(e);
	let best = p.efforts[0];
	for (const a of p.efforts) if (EFFORTS.indexOf(a) <= r) best = a;
	return best;
}

function stepUp(p: Policy, c: Choice, cacheKeptByEffortChange: boolean): { choice: Choice; how: "effort" | "model" | "none" } {
	for (const how of p.step_up.order) {
		if (how === "effort" && cacheKeptByEffortChange) {
			const i = effortRank(p, c.effort);
			if (i < p.efforts.length - 1) return { choice: { tier: c.tier, effort: p.efforts[i + 1] }, how };
		}
		if (how === "model") {
			const i = tierRank(c.tier);
			if (i < TIERS.length - 1) return { choice: { tier: TIERS[i + 1], effort: c.effort }, how };
		}
	}
	// Order exhausted: raise whichever still has room.
	const ei = effortRank(p, c.effort);
	if (ei < p.efforts.length - 1) return { choice: { tier: c.tier, effort: p.efforts[ei + 1] }, how: "effort" };
	return { choice: c, how: "none" };
}

export function stepUpSignals(p: Policy, f: Features): string[] {
	const s: string[] = [];
	if (f.failedCommandsInARow >= p.step_up.failed_commands_in_a_row) s.push(`failed_commands_in_a_row=${f.failedCommandsInARow}`);
	if (f.failingTestRunsAfterEdit >= p.step_up.failing_test_runs_after_edit) s.push(`failing_test_runs_after_edit=${f.failingTestRunsAfterEdit}`);
	if (f.sameFileEditsLast10 >= p.step_up.same_file_edits_in_last_10_calls) s.push(`same_file_edits_in_last_10_calls=${f.sameFileEditsLast10}`);
	if (f.callsWithoutProgress >= p.step_up.calls_without_progress) s.push(`calls_without_progress=${f.callsWithoutProgress}`);
	return s;
}

export interface DecideInput {
	policy: Policy;
	current: Choice;
	features: Features;
	suggestion: EngineSuggestion;
	floor: Choice & { reasons: string[] };
	callsSinceSwitch: number;
	/** Prices a candidate against staying. Injected so the policy stays pure. */
	estimate: (candidate: Choice) => CostEstimate;
	/** Whether an effort change on the current model keeps the vendor's cache. */
	effortChangeKeepsCache: boolean;
}

/**
 * The policy, in order. Each step may change the target and appends to the trail.
 * The last rule that changed the outcome is reported as `rule`.
 */
export function decide(input: DecideInput): PolicyDecision {
	const { policy: p, current, features: f, suggestion: s, floor } = input;
	const trail: string[] = [];
	let rule = "stay:default";
	let target: Choice = { ...current };

	// 1. Engine advice, if confident enough.
	if (s.confidence >= p.no_switch.engine_min_confidence) {
		if (!sameChoice(s, current)) {
			target = { tier: s.tier, effort: clampEffort(p, s.effort) };
			trail.push(`engine:${s.engine} suggests ${s.tier}/${s.effort} (conf ${s.confidence.toFixed(2)})`);
			rule = "engine:advice";
		}
	} else {
		trail.push(`engine:${s.engine} ignored (conf ${s.confidence.toFixed(2)} < ${p.no_switch.engine_min_confidence})`);
	}

	// 2. Step down needs evidence; otherwise a cheaper engine suggestion is refused.
	const isDown = tierRank(target.tier) < tierRank(current.tier) || (target.tier === current.tier && effortRank(p, target.effort) < effortRank(p, current.effort));
	if (isDown) {
		const clean = f.cleanCallsInARow >= p.step_down.after_clean_calls;
		const tests = !p.step_down.require_tests_passing || f.lastTestRun === "pass";
		if (!clean || !tests) {
			target = { ...current };
			trail.push(`step_down:refused (clean_calls=${f.cleanCallsInARow}/${p.step_down.after_clean_calls}, last_test=${f.lastTestRun})`);
			rule = "step_down:not_earned";
		} else {
			rule = "step_down:earned";
			trail.push("step_down:earned");
		}
	}

	// 3. Step up on session signals (one step), effort first where the cache survives it.
	const signals = stepUpSignals(p, f);
	if (signals.length) {
		const base = tierRank(target.tier) > tierRank(current.tier) ? target : current;
		const up = stepUp(p, base, input.effortChangeKeepsCache);
		if (up.how !== "none" && (tierRank(up.choice.tier) > tierRank(target.tier) || effortRank(p, up.choice.effort) > effortRank(p, target.effort) || sameChoice(target, current))) {
			target = up.choice;
			rule = `step_up:${up.how}`;
			trail.push(`step_up:${up.how} on ${signals.join(", ")}`);
		}
	}

	// 4. Cost ceiling: drop to the cheapest choice the floor allows.
	if (f.spentUsd >= p.cost_ceiling_per_task_usd) {
		target = { tier: TIERS[0], effort: p.efforts[0] };
		rule = "ceiling:reached";
		trail.push(`ceiling:reached spent $${f.spentUsd.toFixed(3)} >= $${p.cost_ceiling_per_task_usd}`);
	}

	// 5. Latency target: lower effort one step if the current model is slow.
	if (f.medianLatencySecCurrent !== null && f.medianLatencySecCurrent > p.latency_target_seconds_per_call && rule !== "step_up:effort") {
		const i = effortRank(p, target.effort);
		if (i > 0) {
			target = { tier: target.tier, effort: p.efforts[i - 1] };
			rule = "latency:effort_down";
			trail.push(`latency:median ${f.medianLatencySecCurrent.toFixed(1)}s > ${p.latency_target_seconds_per_call}s`);
		}
	}

	// 6. No-switch guards on model changes (floors still win below).
	const modelChange = target.tier !== current.tier;
	if (modelChange && !rule.startsWith("step_up") && rule !== "ceiling:reached") {
		if (input.callsSinceSwitch < p.no_switch.min_calls_between_switches) {
			target = { tier: current.tier, effort: target.effort };
			rule = "no_switch:too_soon";
			trail.push(`no_switch:too_soon (${input.callsSinceSwitch} < ${p.no_switch.min_calls_between_switches} calls since last switch)`);
		}
	}
	let estimate: CostEstimate | null = null;
	if (!sameChoice(target, current)) {
		estimate = input.estimate(target);
		const down = tierRank(target.tier) < tierRank(current.tier);
		if (down && rule !== "ceiling:reached") {
			if (estimate.cacheWarm && !estimate.candidateKeepsCache && estimate.prefixTokens > p.no_switch.keep_warm_cache_above_tokens) {
				target = { ...current };
				rule = "no_switch:warm_cache";
				trail.push(`no_switch:warm_cache (prefix ${estimate.prefixTokens} tok > ${p.no_switch.keep_warm_cache_above_tokens})`);
			} else if (estimate.paybackCalls === null || estimate.paybackCalls > p.step_down.pay_back_within_calls) {
				target = { ...current };
				rule = "no_switch:no_payback";
				trail.push(`no_switch:no_payback (payback ${estimate.paybackCalls ?? "never"} > ${p.step_down.pay_back_within_calls} calls)`);
			}
		}
	}

	// 7. Floors last: nothing above may go below them.
	const clamped = clampToFloor(p, target, floor);
	if (!sameChoice(clamped, target)) {
		target = clamped;
		rule = "floor:sensitive_path";
		trail.push(`floor:${floor.tier}/${floor.effort} because ${floor.reasons.join("; ")}`);
	}
	if (!sameChoice(target, current) && !estimate) estimate = input.estimate(target);
	if (sameChoice(target, current) && rule === "stay:default" && trail.length === 0) trail.push("stay:no rule fired");
	return { choice: target, rule, trail, floor, switched: !sameChoice(target, current), estimate };
}

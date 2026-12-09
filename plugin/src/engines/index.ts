// Decision engines. Each one maps session features to a suggested tier/effort with a
// confidence. Engines are advice only: the policy (policy.ts) decides. Engines are chosen
// with ROUTER_ENGINE (or the --router-engine flag), never in the policy file, so they
// can be swapped without touching the policy.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Choice, EngineSuggestion, Features } from "../types.ts";

export interface Engine {
	name: string;
	suggest(f: Features, current: Choice): EngineSuggestion;
}

// ── Engine 1: rules ─────────────────────────────────────────────────────────
// Hand-written thresholds over session features. Transparent and deterministic.
export const rulesEngine: Engine = {
	name: "rules",
	suggest(f, current) {
		const trouble =
			(f.failedCommandsInARow >= 2 ? 1 : 0) +
			(f.failingTestRunsAfterEdit >= 2 ? 1 : 0) +
			(f.sameFileEditsLast10 >= 3 ? 1 : 0) +
			(f.callsWithoutProgress >= 6 ? 1 : 0) +
			(f.toolErrorRateLast10 >= 0.5 ? 1 : 0);
		if (trouble >= 2) return s(this.name, "strong", "high", 0.8, `${trouble} trouble signals`);
		if (trouble === 1) return s(this.name, current.tier === "cheap" ? "mid" : "strong", "medium", 0.65, "one trouble signal");
		const hard = f.taskHints.some((h) => h === "concurrency" || h === "security" || h === "refactor" || h === "regression");
		if (f.callIndex === 0) {
			if (f.taskHints.includes("trivial") && !hard) return s(this.name, "cheap", "low", 0.7, "task reads as trivial");
			if (hard || f.taskChars > 4000) return s(this.name, "strong", "medium", 0.6, "task reads as hard or long");
			return s(this.name, "mid", "medium", 0.55, "ordinary task");
		}
		if (f.cleanCallsInARow >= 6 && f.lastTestRun === "pass") return s(this.name, "cheap", "medium", 0.7, "steady progress, tests pass");
		return s(this.name, current.tier, current.effort, 0.5, "no reason to move");
	},
};

// ── Engine 2: logistic regression ───────────────────────────────────────────
// P(the next stretch of work needs the strong tier), from a linear model over features.
// Weights live in weights.json; eval/train_logreg.py refits them on tuning-run traces.
interface Weights {
	version: string;
	trained_on: string;
	bias: number;
	w: Record<string, number>;
	thresholds: { strong: number; cheap: number };
}

export function featureVector(f: Features): Record<string, number> {
	return {
		failed_cmds: Math.min(f.failedCommandsInARow, 5),
		failing_tests: Math.min(f.failingTestRunsAfterEdit, 5),
		same_file_edits: Math.min(f.sameFileEditsLast10, 6),
		no_progress: Math.min(f.callsWithoutProgress, 15) / 5,
		clean_calls: Math.min(f.cleanCallsInARow, 15) / 5,
		err_rate: f.toolErrorRateLast10,
		tests_pass: f.lastTestRun === "pass" ? 1 : 0,
		log_prefix: Math.log10(1 + f.prefixTokens) / 5,
		hint_hard: f.taskHints.some((h) => ["concurrency", "security", "refactor", "regression", "perf"].includes(h)) ? 1 : 0,
		hint_trivial: f.taskHints.includes("trivial") ? 1 : 0,
		task_len: Math.min(f.taskChars, 8000) / 4000,
	};
}

export function makeLogregEngine(weightsPath?: string): Engine {
	const here = dirname(fileURLToPath(import.meta.url));
	const W = JSON.parse(readFileSync(weightsPath ?? join(here, "weights.json"), "utf8")) as Weights;
	return {
		name: `logreg@${W.version}`,
		suggest(f, current) {
			const x = featureVector(f);
			let z = W.bias;
			for (const [k, v] of Object.entries(x)) z += (W.w[k] ?? 0) * v;
			const p = 1 / (1 + Math.exp(-z));
			if (p >= W.thresholds.strong) return s(this.name, "strong", p > 0.85 ? "high" : "medium", p, `P(strong)=${p.toFixed(2)}`);
			if (p <= W.thresholds.cheap) return s(this.name, "cheap", "medium", 1 - p, `P(strong)=${p.toFixed(2)}`);
			// In between: mid tier, confidence = distance from the nearer threshold band.
			const conf = 0.5 + Math.min(p - W.thresholds.cheap, W.thresholds.strong - p);
			return s(this.name, "mid", current.effort === "high" ? "high" : "medium", conf, `P(strong)=${p.toFixed(2)}`);
		},
	};
}

function s(engine: string, tier: Choice["tier"], effort: Choice["effort"], confidence: number, rationale: string): EngineSuggestion {
	return { engine, tier, effort, confidence: Math.round(confidence * 1000) / 1000, rationale };
}

export function getEngine(name: string | undefined): Engine {
	switch ((name ?? "rules").toLowerCase()) {
		case "rules":
			return rulesEngine;
		case "logreg":
			return makeLogregEngine();
		default:
			throw new Error(`Unknown ROUTER_ENGINE "${name}". Use "rules" or "logreg".`);
	}
}

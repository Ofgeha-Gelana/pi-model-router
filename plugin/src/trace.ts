// JSONL traces. One record per routing decision: engine inputs and output, the policy
// rule that fired, stay/switch estimates, the usage the provider actually reported,
// and the task outcome (null in the live record; eval/attach_outcomes.py fills it from
// the Harbor verifier result). A policy change can be replayed against these records.

import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Choice, CostEstimate, EngineSuggestion, Features } from "./types.ts";

export const DECISION_SCHEMA = "copperline-router/decision@1";

export interface ActualUsage {
	model: string;
	effort: string | undefined;
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	/** What the provider billed (or Pi's catalog estimate). $0 on free models. */
	costUsd: number;
	/** Same usage at list price (reference price for free models). */
	listCostUsd?: number;
	latencyMs: number | null;
	stopReason: string;
}

export interface DecisionRecord {
	schema: typeof DECISION_SCHEMA;
	id: string;
	ts: string;
	session_id: string;
	task_id: string;
	level: "call" | "subtask" | "housekeeping" | "retry";
	reason: string;
	call_index: number;
	policy_version: number;
	policy_sha256: string;
	engine: { name: string; inputs: Features | Record<string, unknown>; output: EngineSuggestion | null };
	policy: { rule: string; trail: string[]; floor: Choice & { reasons: string[] } };
	from: { model: string; effort: string } | null;
	to: { model: string; effort: string };
	switched: boolean;
	estimate: CostEstimate | null;
	actual: ActualUsage | null;
	/** Filled offline from the verifier: "pass" | "fail" | "error". */
	outcome: string | null;
}

export class TraceWriter {
	readonly dir: string;
	constructor(dir: string) {
		this.dir = dir;
		mkdirSync(dir, { recursive: true });
	}
	decision(r: DecisionRecord) {
		appendFileSync(join(this.dir, "decisions.jsonl"), `${JSON.stringify(r)}\n`);
	}
	event(kind: string, data: Record<string, unknown>) {
		appendFileSync(join(this.dir, "events.jsonl"), `${JSON.stringify({ kind, ts: new Date().toISOString(), ...data })}\n`);
	}
	receipt(data: Record<string, unknown>) {
		appendFileSync(join(this.dir, "receipts.jsonl"), `${JSON.stringify({ ts: new Date().toISOString(), ...data })}\n`);
	}
}

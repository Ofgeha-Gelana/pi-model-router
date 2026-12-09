// Level 2: sub-task routing. The parent agent hands a bounded piece of work to a child
// Pi process with a WRITTEN SPEC instead of the full history. The child's cache starts
// cold anyway, so this is the cheapest moment to use a different model.
//
// Context the child receives: Pi's default system prompt and tools (no extensions, so no
// nested routing or delegation), the same working directory, and the spec below. Nothing
// else from the parent conversation. Adapted from Pi's examples/extensions/subagent
// (single mode only; process spawning and JSON-event parsing follow that example).

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { basename } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { Engine } from "./engines/index.ts";
import { computeFloor, clampToFloor, effortRank, type Policy, tierRank } from "./policy.ts";
import type { DecisionRecord } from "./trace.ts";
import type { TraceWriter } from "./trace.ts";
import type { Choice, Features, ModelInfo, Tier } from "./types.ts";
import { estimateSwitch, repriceUsage } from "./pricing.ts";

interface Deps {
	policy: Policy;
	engine: Engine;
	infoFor: (ctx: ExtensionContext, tier: Tier) => ModelInfo;
	modelFor: (ctx: ExtensionContext, tier: Tier) => { provider: string; id: string };
	getTrace: () => TraceWriter | null;
	baseRecord: (callIndex: number) => Omit<DecisionRecord, "engine" | "policy" | "from" | "to" | "switched" | "estimate">;
	onSpend: (listUsd: number, paidUsd: number) => void;
	count: () => number;
	pushRecent: (r: DecisionRecord) => void;
	tierOfRef: (ref: string) => Tier | undefined;
}

export const SubtaskParams = Type.Object({
	title: Type.String({ description: "Short name for the sub-task" }),
	goal: Type.String({ description: "What the sub-task must achieve, stated so a newcomer can act on it" }),
	known_facts: Type.String({ description: "What you already learned that the sub-task must not rediscover: root cause, relevant functions, commands that work, dead ends" }),
	files: Type.Array(Type.String(), { description: "Files the sub-task should read or change (repo-relative)" }),
	acceptance: Type.String({ description: "How to tell it is done, e.g. the exact test command that must pass" }),
	constraints: Type.Optional(Type.String({ description: "What not to touch or change" })),
});

export function buildSpec(p: { title: string; goal: string; known_facts: string; files: string[]; acceptance: string; constraints?: string }): string {
	return [
		`# Sub-task: ${p.title}`,
		"",
		"You are working on a delegated sub-task. You do NOT see the parent conversation; everything you need is below.",
		"",
		"## Goal",
		p.goal,
		"",
		"## Already known (do not re-investigate)",
		p.known_facts,
		"",
		"## Files in scope",
		...p.files.map((f) => `- ${f}`),
		"",
		"## Done when",
		p.acceptance,
		"",
		"## Constraints",
		p.constraints?.trim() || "Change only what the goal needs. Do not modify tests unless the goal says so.",
		"",
		"## Report",
		"End with: what you changed (file: summary), the acceptance check you ran and its result, and anything unresolved.",
	].join("\n");
}

function piInvocation(args: string[]): { command: string; args: string[] } {
	const script = process.argv[1];
	if (script && existsSync(script)) return { command: process.execPath, args: [script, ...args] };
	const exe = basename(process.execPath).toLowerCase();
	if (!/^(node|bun)(\.exe)?$/.test(exe)) return { command: process.execPath, args };
	return { command: "pi", args };
}

interface ChildUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	turns: number;
	model: string;
	finalText: string;
	stopReason: string;
	latencyMs: number;
}

async function runChild(cwd: string, provider: string, id: string, effort: string, spec: string, signal?: AbortSignal): Promise<ChildUsage> {
	const args = ["--mode", "json", "-p", "--no-session", "--no-extensions", "--provider", provider, "--model", id, "--thinking", effort, spec];
	const inv = piInvocation(args);
	const u: ChildUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0, model: `${provider}/${id}`, finalText: "", stopReason: "", latencyMs: 0 };
	await new Promise<void>((resolveP) => {
		const proc = spawn(inv.command, inv.args, { cwd, shell: false, stdio: ["ignore", "pipe", "pipe"] });
		let buf = "";
		const onLine = (line: string) => {
			let ev: { type?: string; message?: { role?: string; content?: { type: string; text?: string }[]; usage?: { input: number; output: number; cacheRead: number; cacheWrite: number; cost?: { total?: number } }; stopReason?: string; durationMs?: number } };
			try {
				ev = JSON.parse(line);
			} catch {
				return;
			}
			const m = ev.message;
			if (ev.type !== "message_end" || m?.role !== "assistant" || !m.usage) return;
			u.turns++;
			u.input += m.usage.input;
			u.output += m.usage.output;
			u.cacheRead += m.usage.cacheRead;
			u.cacheWrite += m.usage.cacheWrite;
			u.cost += m.usage.cost?.total ?? 0;
			u.latencyMs += m.durationMs ?? 0;
			u.stopReason = m.stopReason ?? "";
			const text = (m.content ?? []).filter((b) => b.type === "text").map((b) => b.text).join("\n");
			if (text.trim()) u.finalText = text;
		};
		proc.stdout.on("data", (d) => {
			const lines = (buf + d.toString()).split("\n");
			buf = lines.pop() ?? "";
			for (const l of lines) onLine(l);
		});
		proc.on("close", () => {
			if (buf.trim()) onLine(buf);
			resolveP();
		});
		proc.on("error", () => resolveP());
		signal?.addEventListener("abort", () => proc.kill("SIGTERM"), { once: true });
	});
	return u;
}

export function registerSubtaskTool(pi: ExtensionAPI, d: Deps) {
	pi.registerTool({
		name: "delegate_subtask",
		label: "Delegate sub-task",
		description:
			"Hand a self-contained piece of work (e.g. write tests for a function, apply a known fix across files, investigate one question) to a fresh agent with a written spec. The sub-agent does not see this conversation, so put everything it needs in the spec. Returns its report.",
		promptSnippet: "Delegate a self-contained sub-task to a fresh agent with a written spec",
		promptGuidelines: [
			"Use delegate_subtask only for bounded work whose spec you can write completely; keep debugging that depends on this conversation's history in the main session.",
		],
		parameters: SubtaskParams,
		async execute(_id, params, signal, _onUpdate, ctx) {
			const p = d.policy;
			if (d.count() >= p.subtasks.max_per_task) {
				return { content: [{ type: "text", text: `Sub-task limit reached (${p.subtasks.max_per_task} per task). Continue in the main session.` }], details: {}, isError: true };
			}
			const spec = buildSpec(params);
			// Engine input: features of the spec alone (a fresh context has no session signals).
			const f: Features = {
				callIndex: 0, prefixTokens: 0, newTokens: Math.ceil(spec.length / 4), failedCommandsInARow: 0, failingTestRunsAfterEdit: 0,
				sameFileEditsLast10: 0, callsWithoutProgress: 0, cleanCallsInARow: 0, lastTestRun: "none", editsSoFar: 0, toolErrorRateLast10: 0,
				touchedPaths: params.files, mentionedPaths: [], taskChars: spec.length, taskHints: [], secondsSinceLastCall: null,
				compactedSinceLastCall: true, spentUsd: 0, medianLatencySecCurrent: null,
			};
			const sug = d.engine.suggest(f, p.subtasks.default);
			let choice: Choice = { ...p.subtasks.default };
			let rule = "subtask:spec";
			const trail = [`subtask default ${choice.tier}/${choice.effort}`];
			// The engine may raise the sub-task's tier; it may not lower it below the default.
			if (sug.confidence >= p.no_switch.engine_min_confidence && (tierRank(sug.tier) > tierRank(choice.tier) || effortRank(p, sug.effort) > effortRank(p, choice.effort))) {
				choice = { tier: tierRank(sug.tier) > tierRank(choice.tier) ? sug.tier : choice.tier, effort: effortRank(p, sug.effort) > effortRank(p, choice.effort) ? sug.effort : choice.effort };
				rule = "engine:advice";
				trail.push(`engine raised to ${choice.tier}/${choice.effort}`);
			}
			const floor = computeFloor(p, params.files);
			const clamped = clampToFloor(p, choice, floor);
			if (clamped.tier !== choice.tier || clamped.effort !== choice.effort) {
				rule = "floor:sensitive_path";
				trail.push(`floor ${floor.tier}/${floor.effort}: ${floor.reasons.join("; ")}`);
			}
			choice = clamped;
			const model = d.modelFor(ctx, choice.tier);
			const info = d.infoFor(ctx, choice.tier);
			// A fresh context is a cold cache on every model: price it as a cold start.
			const estimate = estimateSwitch({
				current: info, candidate: info, prefixTokens: 0, newTokens: Math.ceil(spec.length / 4) + 6000, expectedOutput: 1500, growthPerCall: 2000,
				secondsSinceLastCall: null, compactedSinceLastCall: true, cacheLifetimeSec: 300, effortChangeKeepsCache: false, sameModel: true,
			});
			const started = Date.now();
			const u = await runChild(ctx.cwd, model.provider, model.id, choice.effort, spec, signal);
			const parentModel = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "unknown";
			const rec: DecisionRecord = {
				...d.baseRecord(-1),
				engine: { name: d.engine.name, inputs: { ...f, spec_chars: spec.length }, output: sug },
				policy: { rule, trail, floor },
				from: { model: parentModel, effort: ctx.thinkingLevel ?? "" },
				to: { model: info.ref, effort: choice.effort },
				switched: true,
				estimate,
				actual: { model: u.model, effort: choice.effort, input: u.input, output: u.output, cacheRead: u.cacheRead, cacheWrite: u.cacheWrite, costUsd: u.cost, listCostUsd: repriceUsage(u, info.prices), latencyMs: Date.now() - started, stopReason: `${u.stopReason}; turns=${u.turns}` },
			};
			d.getTrace()?.decision(rec);
			d.pushRecent(rec);
			const listUsd = repriceUsage(u, info.prices);
			d.onSpend(listUsd, u.cost);
			const total = u.input + u.output + u.cacheRead + u.cacheWrite;
			return {
				content: [{ type: "text", text: `${u.finalText || "(sub-agent produced no final text)"}\n\n[sub-task ran on ${info.ref} at ${choice.effort} effort, ${u.turns} calls, $${u.cost.toFixed(4)}]` }],
				details: { model: info.ref, effort: choice.effort, rule, turns: u.turns, costUsd: u.cost },
				usage: { input: u.input, output: u.output, cacheRead: u.cacheRead, cacheWrite: u.cacheWrite, totalTokens: total, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: u.cost } },
				isError: u.turns === 0,
			};
		},
	});
}

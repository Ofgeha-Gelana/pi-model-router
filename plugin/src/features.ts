// Session signals, computed from the transcript Pi passes to route().
// Only structural facts (tool calls, tool results, usage) feed step-up/step-down.
// Task text feeds the engine and may only RAISE floors (mentionedPaths).

import type { Features } from "./types.ts";

// Loose message shapes so this module needs no Pi imports and can be replayed offline.
type Block = { type: string; text?: string; id?: string; name?: string; arguments?: Record<string, unknown> };
export type Msg =
	| { role: "system"; content?: unknown }
	| { role: "user"; content: string | Block[] }
	| { role: "assistant"; content: Block[]; usage?: { input: number; output: number; cacheRead: number; cacheWrite: number }; model?: string; durationMs?: number }
	| { role: "toolResult"; toolCallId: string; toolName: string; content: Block[]; isError: boolean };

const TEST_CMD = /\b(pytest|py\.test|tox|nox|unittest|npm (run )?test|yarn test|pnpm test|jest|vitest|mocha|go test|cargo test|mvn( -\S+)* test|gradle test|rspec|phpunit|make test|ctest)\b/i;
const TEST_FAIL = /(\b\d+ (failed|errors?)\b|\bFAILED\b|\bFAIL\b|AssertionError|Traceback \(most recent call last\)|tests? failed|ERRORS?\b.*collect)/;
const TEST_PASS = /(\b\d+ passed\b|\bOK\b( \(|$)|\bPASS\b|all tests passed|test result: ok)/;
const EXIT_NONZERO = /(exit(ed)?( with)?( status| code)?:? *[1-9]\d*|command failed|non-zero exit)/i;
const EDIT_TOOLS = new Set(["edit", "write", "multiedit", "apply_patch"]);
const PATH_ARGS = ["path", "file_path", "filePath", "file", "cwd", "directory"];
const PATH_IN_TEXT = /(?:^|[\s'"`(])((?:\.{0,2}\/)?(?:[\w.-]+\/)+[\w.*-]*)/g;

const HINTS: Record<string, RegExp> = {
	concurrency: /\b(race|deadlock|thread|async|concurren|lock)\w*/i,
	security: /\b(auth|token|secret|crypt|permission|csrf|xss|injection)\w*/i,
	refactor: /\b(refactor|redesign|architecture|migrat)\w*/i,
	perf: /\b(perf|slow|latency|memory leak|optimi[sz])\w*/i,
	trivial: /\b(typo|rename|docstring|comment|readme|bump version|lint)\b/i,
	regression: /\b(regression|used to work|broke|broken since)\b/i,
};

export function textOf(content: string | Block[] | undefined): string {
	if (!content) return "";
	if (typeof content === "string") return content;
	return content.map((b) => (b.type === "text" ? (b.text ?? "") : "")).join("\n");
}

export function extractPaths(text: string): string[] {
	const out = new Set<string>();
	for (const m of text.matchAll(PATH_IN_TEXT)) {
		const p = m[1].replace(/[.,:;)]+$/, "");
		if (p.length > 2 && !p.startsWith("http") && !p.includes("//")) out.add(p);
	}
	return [...out];
}

export interface FeatureContext {
	now: number;
	lastCallAt: number | null;
	compactedSinceLastCall: boolean;
	spentUsd: number;
	/** Recent per-call latencies (seconds) on the current physical model. */
	latenciesCurrent: number[];
}

export function median(xs: number[]): number | null {
	if (!xs.length) return null;
	const s = [...xs].sort((a, b) => a - b);
	const m = Math.floor(s.length / 2);
	return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

export function computeFeatures(messages: readonly Msg[], fc: FeatureContext): Features {
	const calls = new Map<string, { name: string; args: Record<string, unknown> }>();
	const touched = new Set<string>();
	const recentToolCalls: { name: string; path?: string }[] = [];
	let callIndex = 0;
	let lastUsage: { input: number; output: number; cacheRead: number; cacheWrite: number } | undefined;
	let lastAssistantIdx = -1;
	let failedInARow = 0;
	let failingTestsAfterEdit = 0;
	let lastTest: "pass" | "fail" | "none" = "none";
	let edits = 0;
	let callsSinceProgress = 0;
	let callsSinceFailure = 0;
	const recentResults: boolean[] = [];
	const firstUser = messages.find((m) => m.role === "user") as Extract<Msg, { role: "user" }> | undefined;
	const taskText = textOf(firstUser?.content);

	messages.forEach((m, i) => {
		if (m.role === "assistant") {
			callIndex++;
			lastAssistantIdx = i;
			if (m.usage) lastUsage = m.usage;
			callsSinceProgress++;
			callsSinceFailure++;
			for (const b of m.content) {
				if (b.type !== "toolCall" || !b.id) continue;
				const args = (b.arguments ?? {}) as Record<string, unknown>;
				calls.set(b.id, { name: b.name ?? "", args });
				let path: string | undefined;
				for (const k of PATH_ARGS) if (typeof args[k] === "string") path = args[k] as string;
				if (path) touched.add(path);
				if (typeof args.command === "string") for (const p of extractPaths(args.command)) touched.add(p);
				recentToolCalls.push({ name: b.name ?? "", path });
			}
		} else if (m.role === "toolResult") {
			const call = calls.get(m.toolCallId);
			const out = textOf(m.content);
			const cmd = typeof call?.args.command === "string" ? (call.args.command as string) : "";
			const isBash = m.toolName === "bash";
			const failed = m.isError || (isBash && EXIT_NONZERO.test(out.slice(-400)));
			recentResults.push(failed);
			if (isBash && TEST_CMD.test(cmd)) {
				const pass = !failed && TEST_PASS.test(out) && !TEST_FAIL.test(out);
				lastTest = pass ? "pass" : "fail";
				if (pass) {
					callsSinceProgress = 0;
					failingTestsAfterEdit = 0;
				} else if (edits > 0) failingTestsAfterEdit++;
			}
			if (isBash) failedInARow = failed ? failedInARow + 1 : 0;
			if (EDIT_TOOLS.has(m.toolName) && !m.isError) {
				edits++;
				callsSinceProgress = 0;
			}
			if (failed || lastTest === "fail") callsSinceFailure = 0;
		}
	});

	const last10 = recentToolCalls.slice(-10);
	const perFile = new Map<string, number>();
	for (const c of last10) if (EDIT_TOOLS.has(c.name) && c.path) perFile.set(c.path, (perFile.get(c.path) ?? 0) + 1);
	const sameFile = Math.max(0, ...perFile.values());
	const r10 = recentResults.slice(-10);

	let newChars = 0;
	for (const m of messages.slice(lastAssistantIdx + 1)) {
		if (m.role === "user" || m.role === "toolResult") newChars += textOf(m.content as Block[]).length;
	}
	const prefixTokens = lastUsage ? lastUsage.input + lastUsage.cacheRead + lastUsage.cacheWrite + lastUsage.output : 0;

	return {
		callIndex,
		prefixTokens,
		newTokens: Math.ceil(newChars / 4) + (lastUsage ? 0 : estimateSystemTokens(messages)),
		failedCommandsInARow: failedInARow,
		failingTestRunsAfterEdit: failingTestsAfterEdit,
		sameFileEditsLast10: sameFile,
		callsWithoutProgress: callsSinceProgress,
		cleanCallsInARow: callsSinceFailure,
		lastTestRun: lastTest,
		editsSoFar: edits,
		toolErrorRateLast10: r10.length ? r10.filter(Boolean).length / r10.length : 0,
		touchedPaths: [...touched],
		mentionedPaths: extractPaths(taskText),
		taskChars: taskText.length,
		taskHints: Object.entries(HINTS).filter(([, rx]) => rx.test(taskText)).map(([k]) => k),
		secondsSinceLastCall: fc.lastCallAt === null ? null : (fc.now - fc.lastCallAt) / 1000,
		compactedSinceLastCall: fc.compactedSinceLastCall,
		spentUsd: fc.spentUsd,
		medianLatencySecCurrent: median(fc.latenciesCurrent),
	};
}

function estimateSystemTokens(messages: readonly Msg[]): number {
	let chars = 0;
	for (const m of messages) if (m.role === "system") chars += JSON.stringify(m.content ?? "").length;
	return Math.ceil(chars / 4);
}

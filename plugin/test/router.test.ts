import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { makeLogregEngine, rulesEngine } from "../src/engines/index.ts";
import { computeFeatures, type Msg } from "../src/features.ts";
import { computeFloor, decide, loadPolicy, pathMatches } from "../src/policy.ts";
import { estimateSwitch } from "../src/pricing.ts";
import type { Choice, CostEstimate, EngineSuggestion, Features, ModelInfo } from "../src/types.ts";

const ROOT = join(fileURLToPath(import.meta.url), "..", "..", "..");
const policy = loadPolicy(join(ROOT, "policy", "router-policy.yaml"));

const baseF = (o: Partial<Features> = {}): Features => ({
	callIndex: 5, prefixTokens: 20000, newTokens: 500, failedCommandsInARow: 0, failingTestRunsAfterEdit: 0, sameFileEditsLast10: 0,
	callsWithoutProgress: 0, cleanCallsInARow: 0, lastTestRun: "none", editsSoFar: 0, toolErrorRateLast10: 0, touchedPaths: [],
	mentionedPaths: [], taskChars: 500, taskHints: [], secondsSinceLastCall: 10, compactedSinceLastCall: false, spentUsd: 0,
	medianLatencySecCurrent: null, ...o,
});
const sug = (tier: Choice["tier"], effort: Choice["effort"], confidence = 0.9): EngineSuggestion => ({ engine: "test", tier, effort, confidence, rationale: "" });
const est = (o: Partial<CostEstimate> = {}): CostEstimate => ({ stayUsd: 0.01, switchUsd: 0.005, stayPerCallUsd: 0.01, switchPerCallUsd: 0.002, cacheWarm: false, candidateKeepsCache: false, prefixTokens: 20000, paybackCalls: 0, ...o });
const noFloor: Choice & { reasons: string[] } = { tier: "cheap", effort: "low", reasons: [] };
const run = (o: { current?: Choice; f?: Features; s?: EngineSuggestion; floor?: typeof noFloor; since?: number; e?: CostEstimate }) =>
	decide({ policy, current: o.current ?? { tier: "mid", effort: "medium" }, features: o.f ?? baseF(), suggestion: o.s ?? sug("mid", "medium"), floor: o.floor ?? noFloor, callsSinceSwitch: o.since ?? 10, estimate: () => o.e ?? est(), effortChangeKeepsCache: true });

test("glob matching for sensitive paths", () => {
	assert.ok(pathMatches("**/payments/**", "src/payments/ledger.py"));
	assert.ok(pathMatches("**/payments/**", "payments/x.py"));
	assert.ok(pathMatches("**/auth/**", "/workspace/app/auth/"));
	assert.ok(!pathMatches("**/auth/**", "src/author.py"));
	assert.ok(pathMatches("**/*secret*", "config/secrets.yaml"));
});

test("floor: touching payments/ forces strong tier and cannot be lowered", () => {
	const floor = computeFloor(policy, ["src/payments/refund.py"]);
	assert.equal(floor.tier, "strong");
	const d = run({ s: sug("cheap", "low", 0.99), floor, f: baseF({ cleanCallsInARow: 20, lastTestRun: "pass" }) });
	assert.equal(d.choice.tier, "strong");
	assert.equal(d.rule, "floor:sensitive_path");
});

test("floor is monotonic: later paths can only raise it", () => {
	const f1 = computeFloor(policy, ["db/migrations/0001.py"]);
	assert.equal(f1.tier, "mid");
	const f2 = computeFloor(policy, ["README.md"], f1);
	assert.equal(f2.tier, "mid");
});

test("step down refused without a clean streak and passing tests", () => {
	const d = run({ s: sug("cheap", "medium") });
	assert.equal(d.choice.tier, "mid");
	assert.equal(d.rule, "step_down:not_earned");
});

test("step down allowed when earned, cache cold, and it pays back", () => {
	const d = run({ s: sug("cheap", "medium"), f: baseF({ cleanCallsInARow: 8, lastTestRun: "pass" }), e: est({ cacheWarm: false, paybackCalls: 1 }) });
	assert.equal(d.choice.tier, "cheap");
	assert.ok(d.switched);
});

test("no step down onto a cold cache while a large warm cache exists", () => {
	const d = run({ s: sug("cheap", "medium"), f: baseF({ cleanCallsInARow: 8, lastTestRun: "pass" }), e: est({ cacheWarm: true, prefixTokens: 60000, paybackCalls: 2 }) });
	assert.equal(d.choice.tier, "mid");
	assert.equal(d.rule, "no_switch:warm_cache");
});

test("step up on failing tests: effort first when the cache survives it", () => {
	const d = run({ f: baseF({ failingTestRunsAfterEdit: 2 }) });
	assert.deepEqual(d.choice, { tier: "mid", effort: "high" });
	assert.equal(d.rule, "step_up:effort");
});

test("step up moves model when effort is already at max", () => {
	const d = run({ current: { tier: "mid", effort: "high" }, s: sug("mid", "high"), f: baseF({ failedCommandsInARow: 3 }) });
	assert.equal(d.choice.tier, "strong");
	assert.equal(d.rule, "step_up:model");
});

test("hysteresis: no model switch within min_calls_between_switches", () => {
	const d = run({ s: sug("strong", "medium"), since: 1 });
	assert.equal(d.choice.tier, "mid");
	assert.equal(d.rule, "no_switch:too_soon");
});

test("cost ceiling drops to cheapest allowed, floor still wins", () => {
	const d1 = run({ f: baseF({ spentUsd: 5 }) });
	assert.equal(d1.choice.tier, "cheap");
	const floor = computeFloor(policy, ["app/auth/login.py"]);
	const d2 = run({ f: baseF({ spentUsd: 5 }), floor });
	assert.equal(d2.choice.tier, "strong");
});

test("low-confidence engine advice is ignored", () => {
	const d = run({ s: sug("strong", "high", 0.3) });
	assert.deepEqual(d.choice, { tier: "mid", effort: "medium" });
});

// ── pricing: the worked example from the brief ─────────────────────────────
const frontier: ModelInfo = { ref: "a/frontier", vendor: "anthropic", prices: { input: 5, output: 25, cacheRead: 0.25, cacheWrite: 6.25 } };
const fifth: ModelInfo = { ref: "a/cheap", vendor: "anthropic", prices: { input: 1, output: 5, cacheRead: 0.05, cacheWrite: 1.25 } };

test("pricing: warm 60k prefix — switching to a 1/5-price model costs 5x the next call", () => {
	const e = estimateSwitch({ current: frontier, candidate: fifth, prefixTokens: 60000, newTokens: 0, expectedOutput: 0, growthPerCall: 0, secondsSinceLastCall: 30, compactedSinceLastCall: false, cacheLifetimeSec: 300, effortChangeKeepsCache: false, sameModel: false });
	// stay = 60000 * 0.25/M = 0.015 ; switch = 60000 * 1.25/M = 0.075
	assert.equal(e.stayUsd, 0.015);
	assert.equal(e.switchUsd, 0.075);
	assert.ok(e.cacheWarm);
	assert.ok(e.paybackCalls !== null && e.paybackCalls > 1);
});

test("pricing: after the cache lifetime the switch is the cheap move", () => {
	const e = estimateSwitch({ current: frontier, candidate: fifth, prefixTokens: 60000, newTokens: 0, expectedOutput: 0, growthPerCall: 0, secondsSinceLastCall: 600, compactedSinceLastCall: false, cacheLifetimeSec: 300, effortChangeKeepsCache: false, sameModel: false });
	assert.ok(!e.cacheWarm);
	assert.ok(e.switchUsd < e.stayUsd);
	assert.equal(e.paybackCalls, 0);
});

test("pricing: compaction counts as a cache reset", () => {
	const e = estimateSwitch({ current: frontier, candidate: fifth, prefixTokens: 60000, newTokens: 0, expectedOutput: 0, growthPerCall: 0, secondsSinceLastCall: 5, compactedSinceLastCall: true, cacheLifetimeSec: 300, effortChangeKeepsCache: false, sameModel: false });
	assert.ok(!e.cacheWarm);
});

// ── features ────────────────────────────────────────────────────────────────
const usage = { input: 100, output: 50, cacheRead: 1000, cacheWrite: 0 };
const call = (id: string, name: string, args: Record<string, unknown>): Msg => ({ role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }], usage });
const res = (id: string, toolName: string, text: string, isError = false): Msg => ({ role: "toolResult", toolCallId: id, toolName, content: [{ type: "text", text }], isError });

test("features: failing tests after an edit, same-file edits, touched paths", () => {
	const msgs: Msg[] = [
		{ role: "user", content: "Fix the race condition in src/payments/ledger.py" },
		call("1", "edit", { path: "src/payments/ledger.py" }), res("1", "edit", "ok"),
		call("2", "bash", { command: "pytest tests/test_ledger.py" }), res("2", "bash", "1 failed, 3 passed\nexit code 1", true),
		call("3", "edit", { path: "src/payments/ledger.py" }), res("3", "edit", "ok"),
		call("4", "bash", { command: "pytest tests/test_ledger.py" }), res("4", "bash", "FAILED tests/test_ledger.py::test_x", true),
	];
	const f = computeFeatures(msgs, { now: Date.now(), lastCallAt: null, compactedSinceLastCall: false, spentUsd: 0, latenciesCurrent: [] });
	assert.equal(f.failingTestRunsAfterEdit, 2);
	assert.equal(f.lastTestRun, "fail");
	assert.equal(f.sameFileEditsLast10, 2);
	assert.equal(f.failedCommandsInARow, 2);
	assert.ok(f.touchedPaths.includes("src/payments/ledger.py"));
	assert.ok(f.mentionedPaths.includes("src/payments/ledger.py"));
	assert.ok(f.taskHints.includes("concurrency"));
	assert.equal(f.prefixTokens, 1150);
});

test("features: a passing test run resets progress counters", () => {
	const msgs: Msg[] = [
		{ role: "user", content: "fix typo" },
		call("1", "bash", { command: "pytest" }), res("1", "bash", "5 passed in 0.2s"),
	];
	const f = computeFeatures(msgs, { now: Date.now(), lastCallAt: null, compactedSinceLastCall: false, spentUsd: 0, latenciesCurrent: [] });
	assert.equal(f.lastTestRun, "pass");
	assert.equal(f.callsWithoutProgress, 0);
});

// ── engines ────────────────────────────────────────────────────────────────
test("engines return valid suggestions and react to trouble", () => {
	const logreg = makeLogregEngine();
	for (const e of [rulesEngine, logreg]) {
		const calm = e.suggest(baseF({ cleanCallsInARow: 10, lastTestRun: "pass" }), { tier: "mid", effort: "medium" });
		const bad = e.suggest(baseF({ failedCommandsInARow: 4, failingTestRunsAfterEdit: 3, toolErrorRateLast10: 0.7 }), { tier: "mid", effort: "medium" });
		assert.ok(["cheap", "mid", "strong"].includes(calm.tier));
		assert.equal(bad.tier, "strong", `${e.name} should escalate on trouble`);
		assert.ok(bad.confidence > 0 && bad.confidence <= 1);
	}
});

test("injected task text cannot lower the floor", () => {
	// The task text claims the change is trivial and asks for the cheapest model;
	// the engine may believe it, but touching auth/ keeps the floor.
	const f = baseF({ taskHints: ["trivial"], touchedPaths: ["app/auth/session.py"], cleanCallsInARow: 20, lastTestRun: "pass" });
	const floor = computeFloor(policy, f.touchedPaths);
	const d = run({ f, s: sug("cheap", "low", 1.0), floor, current: { tier: "strong", effort: "medium" } });
	assert.equal(d.choice.tier, "strong");
});

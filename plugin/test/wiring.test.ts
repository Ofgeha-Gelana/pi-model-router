// Drives the real extension factory with a fake Pi API: registers the virtual model,
// routes synthetic requests, attaches usage on message_end, writes traces, and the
// /route command switches routing off and on. No network, no Pi process.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import router from "../src/index.ts";

const PRICES: Record<string, { input: number; output: number; cacheRead: number; cacheWrite: number }> = {
	// Free variants bill $0 in Pi's catalog; the router must price them from reference-prices.json.
	"google/gemma-4-26b-a4b-it:free": { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	"google/gemma-4-31b-it:free": { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	"nvidia/nemotron-3-ultra-550b-a55b:free": { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const model = (id: string) => ({ provider: "openrouter", id, cost: PRICES[id] });

function harness() {
	const handlers = new Map<string, ((e: unknown, c: unknown) => unknown)[]>();
	const commands = new Map<string, { handler: (a: string, c: unknown) => Promise<void> }>();
	let virtual: { route: (r: unknown, c: unknown) => Promise<{ model: { id: string }; thinkingLevel: string; state?: unknown }> } | null = null;
	const selected: string[] = [];
	const dir = mkdtempSync(join(tmpdir(), "router-test-"));
	process.env.ROUTER_TRACE_DIR = dir;
	const ctx = {
		mode: "print",
		hasUI: false,
		cwd: "/workspace",
		model: { provider: "openrouter", id: "copperline/auto" },
		thinkingLevel: "medium",
		modelRegistry: { find: (p: string, id: string) => (p === "openrouter" && PRICES[id] ? model(id) : p === "openrouter" && id === "copperline/auto" ? { provider: p, id } : undefined) },
		sessionManager: { getSessionId: () => "s1", getSessionDir: () => dir, getBranch: () => [] },
		ui: { notify() {}, setStatus() {} },
	};
	const pi = {
		on: (ev: string, h: (e: unknown, c: unknown) => unknown) => handlers.set(ev, [...(handlers.get(ev) ?? []), h]),
		registerFlag() {},
		getFlag: () => false,
		registerVirtualModel: (v: typeof virtual) => (virtual = v),
		registerCommand: (n: string, c: { handler: (a: string, c: unknown) => Promise<void> }) => commands.set(n, c),
		registerTool() {},
		setModel: async (m: { id: string }) => (selected.push(m.id), true),
		setThinkingLevel() {},
	};
	router(pi as never);
	const emit = async (ev: string, e: unknown) => {
		for (const h of handlers.get(ev) ?? []) await h(e, ctx);
	};
	return { ctx, emit, route: (r: unknown) => virtual!.route(r, ctx), commands, selected, dir };
}

const asst = (id: string, usage: Record<string, number>, toolCalls: { id: string; name: string; arguments: Record<string, unknown> }[] = []) => ({
	role: "assistant", provider: "openrouter", model: id, content: toolCalls.map((t) => ({ type: "toolCall", ...t })),
	usage: { ...usage, totalTokens: 0, cost: { total: 0.001 } }, timestamp: Date.now() - 2000, durationMs: 1500, stopReason: "toolUse",
});

test("plugin loads, routes, records usage, and can be switched off", async () => {
	const h = harness();
	await h.emit("session_start", { reason: "startup" });
	const loaded = readFileSync(join(h.dir, "events.jsonl"), "utf8");
	assert.match(loaded, /"kind":"loaded"/);
	assert.match(loaded, /"pi_version"/);

	// First call: policy start = mid/medium.
	const messages: unknown[] = [{ role: "system", content: "sys" }, { role: "user", content: "Add a --verbose flag to the CLI in src/cli.py", timestamp: Date.now() }];
	const r1 = await h.route({ reason: "user", messages, thinkingLevel: "medium", model: {} });
	assert.equal(r1.model.id, "google/gemma-4-31b-it:free");
	assert.equal(r1.thinkingLevel, "medium");
	const a1 = asst("google/gemma-4-31b-it:free", { input: 3000, output: 200, cacheRead: 0, cacheWrite: 0 }, [{ id: "t1", name: "read", arguments: { path: "src/auth/session.py" } }]);
	await h.emit("message_end", { message: a1 });

	// Second call: the agent read a file under auth/, so the floor forces the strong tier.
	messages.push(a1, { role: "toolResult", toolCallId: "t1", toolName: "read", content: [{ type: "text", text: "..." }], isError: false });
	const r2 = await h.route({ reason: "continuation", messages, thinkingLevel: "medium", model: {}, state: r1.state });
	assert.equal(r2.model.id, "nvidia/nemotron-3-ultra-550b-a55b:free");
	await h.emit("message_end", { message: asst("nvidia/nemotron-3-ultra-550b-a55b:free", { input: 100, output: 300, cacheRead: 0, cacheWrite: 3200 }) });

	const recs = readFileSync(join(h.dir, "decisions.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
	assert.equal(recs.length, 2);
	assert.equal(recs[1].policy.rule, "floor:sensitive_path");
	assert.ok(recs[1].switched);
	assert.ok(recs[1].estimate, "switch was priced before it happened");
	assert.equal(recs[1].actual.cacheWrite, 3200);
	assert.equal(recs[1].outcome, null);
	// Billed $0.001 (fake), but list price comes from reference-prices.json: 100*0.5 + 300*2.15 + 3200*0.5 per M.
	assert.equal(recs[1].actual.costUsd, 0.001);
	assert.ok(Math.abs(recs[1].actual.listCostUsd - (100 * 0.5 + 300 * 2.15 + 3200 * 0.5) / 1e6) < 1e-12);
	assert.ok(recs[1].estimate.switchUsd > 0, "switch estimate uses list prices, not $0");

	// Housekeeping requests are routed by policy without state.
	const rh = await h.route({ reason: "direct", messages, thinkingLevel: "medium", model: {} });
	assert.equal(rh.model.id, "google/gemma-4-31b-it:free");

	// /route off pins configuration A's model.
	const logs: string[] = [];
	const orig = console.log;
	console.log = (s: string) => logs.push(s);
	await h.commands.get("route")!.handler("off", h.ctx);
	await h.commands.get("route")!.handler("", h.ctx);
	console.log = orig;
	assert.deepEqual(h.selected, ["nvidia/nemotron-3-ultra-550b-a55b:free"]);
	assert.match(logs[0], /Routing is OFF/);
	assert.match(logs[1], /Call 1: moved from/);
});

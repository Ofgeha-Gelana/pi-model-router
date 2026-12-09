// Copperline router: a Pi extension that routes each LLM call (and each delegated
// sub-task) to a model and reasoning effort, under a readable policy.
//
// Level 1, between LLM calls: a virtual model `openrouter/copperline/auto`. Pi calls
//   route() before every request, so a decision takes effect on the very next call.
//   Context: Pi's own, untouched (we never rewrite the request).
// Level 2, sub-tasks: the `delegate_subtask` tool runs a child Pi in a fresh context
//   with a written spec (see subtask.ts).
//
// Off switch: `/route off` pins Pi to one model (policy.pinned_when_off) via pi.setModel.

import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { VERSION as PI_VERSION } from "@earendil-works/pi-coding-agent";
import { getEngine } from "./engines/index.ts";
import { explain, oneLine, type Receipt, receiptText } from "./explain.ts";
import { computeFeatures, type Msg, median } from "./features.ts";
import { computeFloor, decide, loadPolicy, type Policy, tierRank } from "./policy.ts";
import { estimateSwitch, repriceUsage } from "./pricing.ts";
import { registerSubtaskTool } from "./subtask.ts";
import { type DecisionRecord, DECISION_SCHEMA, TraceWriter } from "./trace.ts";
import type { Choice, ModelInfo, Prices, RouterState, Tier } from "./types.ts";
import { TIERS } from "./types.ts";

export const PLUGIN_VERSION = "0.1.0";
export const VIRTUAL_PROVIDER = "openrouter";
export const VIRTUAL_ID = "copperline/auto";

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(HERE, "..");

function findPolicyPath(): string {
	const candidates = [process.env.ROUTER_POLICY, join(PLUGIN_ROOT, "router-policy.yaml"), join(PLUGIN_ROOT, "..", "policy", "router-policy.yaml")];
	for (const c of candidates) if (c && existsSync(c)) return c;
	throw new Error(`router-policy.yaml not found (tried ${candidates.filter(Boolean).join(", ")})`);
}

export function splitRef(ref: string): { provider: string; id: string } {
	const i = ref.indexOf("/");
	return { provider: ref.slice(0, i), id: ref.slice(i + 1) };
}

/** Upstream vendor that owns the prompt cache: for gateways, the first path segment of the id. */
export function vendorOf(provider: string, id: string): string {
	if (["openrouter", "vercel-ai-gateway", "harbor-endpoint"].includes(provider) && id.includes("/")) return id.split("/")[0];
	return provider;
}

export default function copperlineRouter(pi: ExtensionAPI) {
	const policyPath = findPolicyPath();
	const policyText = readFileSync(policyPath, "utf8");
	const policySha = createHash("sha256").update(policyText).digest("hex").slice(0, 16);
	const policy: Policy = loadPolicy(policyPath);
	const engine = getEngine(process.env.ROUTER_ENGINE);

	let trace: TraceWriter | null = null;
	let sessionId = "unknown";
	const taskId = process.env.ROUTER_TASK_ID ?? "";
	let pending: DecisionRecord | null = null;
	let pendingStartedAt = 0;
	const recent: DecisionRecord[] = [];
	let compactedFlag = false;
	let routingOn = true;
	const subtaskSpend = { usd: 0, paidUsd: 0, count: 0 };

	pi.registerFlag("router-off", { description: "Start with routing off (pinned model)", type: "boolean", default: false });

	// ── model lookups ─────────────────────────────────────────────────────────
	const modelFor = (ctx: ExtensionContext, tier: Tier) => {
		const { provider, id } = splitRef(policy.tiers[tier]);
		const m = ctx.modelRegistry.find(provider, id);
		if (!m) throw new Error(`Policy tier ${tier} names ${policy.tiers[tier]}, which is not in Pi's catalog`);
		return m;
	};
	// Free models bill $0: route and report at their paid twin's list price (reference-prices.json).
	const refPrices: Record<string, Prices> = policy.reference_prices_file
		? JSON.parse(readFileSync(resolve(dirname(policyPath), policy.reference_prices_file), "utf8"))
		: {};
	const pricesOf = (ref: string, catalog?: Prices): Prices => {
		const r = refPrices[ref];
		if (r) return { input: r.input, output: r.output, cacheRead: r.cacheRead, cacheWrite: r.cacheWrite };
		return catalog ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	};
	const infoFor = (ctx: ExtensionContext, tier: Tier): ModelInfo => {
		const m = modelFor(ctx, tier);
		const ref = `${m.provider}/${m.id}`;
		return { ref, vendor: vendorOf(m.provider, m.id), prices: pricesOf(ref, { input: m.cost.input, output: m.cost.output, cacheRead: m.cost.cacheRead, cacheWrite: m.cost.cacheWrite }) };
	};
	/** Cost of one reported usage at list price (reference price for free models, else what Pi recorded). */
	const listCost = (provider: string | undefined, model: string | undefined, u: { input: number; output: number; cacheRead: number; cacheWrite: number; cost?: { total?: number } }) => {
		const ref = `${provider}/${model}`;
		return refPrices[ref] ? repriceUsage(u, refPrices[ref]) : (u.cost?.total ?? 0);
	};
	const tierOfRef = (ref: string): Tier | undefined => TIERS.find((t) => policy.tiers[t] === ref);
	const lifetime = (vendor: string) => policy.cache.lifetime_seconds[vendor] ?? policy.cache.lifetime_seconds.default ?? 300;
	const effortKeeps = (vendor: string) => policy.cache.effort_change_keeps_cache[vendor] ?? policy.cache.effort_change_keeps_cache.default ?? false;

	function flushPending(actualMissing: string) {
		if (!pending) return;
		trace?.decision({ ...pending, actual: null, policy: { ...pending.policy, trail: [...pending.policy.trail, `no_usage:${actualMissing}`] } });
		recent.push(pending);
		pending = null;
	}

	function baseRecord(level: DecisionRecord["level"], reason: string, callIndex: number): Omit<DecisionRecord, "engine" | "policy" | "from" | "to" | "switched" | "estimate"> {
		return {
			schema: DECISION_SCHEMA,
			id: randomUUID(),
			ts: new Date().toISOString(),
			session_id: sessionId,
			task_id: taskId,
			level,
			reason,
			call_index: callIndex,
			policy_version: policy.version,
			policy_sha256: policySha,
			actual: null,
			outcome: null,
		};
	}

	// ── level 1: per-call routing ─────────────────────────────────────────────
	pi.registerVirtualModel<RouterState>({
		provider: VIRTUAL_PROVIDER,
		id: VIRTUAL_ID,
		name: "Copperline Auto (routed)",
		thinkingLevels: ["low", "medium", "high"],
		route(request, ctx) {
			flushPending("superseded");
			const messages = request.messages as unknown as Msg[];

			// Pi's own housekeeping (compaction summaries etc.): fixed by policy, no state.
			if (request.reason === "direct") {
				const m = modelFor(ctx, policy.housekeeping.tier);
				pending = {
					...baseRecord("housekeeping", "direct", -1),
					engine: { name: "none", inputs: {}, output: null },
					policy: { rule: "housekeeping", trail: ["housekeeping"], floor: { ...policy.housekeeping, reasons: [] } },
					from: null,
					to: { model: `${m.provider}/${m.id}`, effort: policy.housekeeping.effort },
					switched: false,
					estimate: null,
				};
				pendingStartedAt = Date.now();
				return { model: m, thinkingLevel: policy.housekeeping.effort };
			}

			const state: RouterState = request.state ?? {
				current: { ...policy.start },
				lastSwitchCall: 0,
				callIndex: 0,
				lastCallAt: null,
				floor: { tier: TIERS[0], effort: policy.efforts[0], reasons: [] },
				spentUsd: 0,
			};
			const current: Choice = { ...state.current };
			const curInfo = infoFor(ctx, current.tier);

			const assistants = messages.filter((m) => m.role === "assistant") as Extract<Msg, { role: "assistant" }>[];
			const lastA = assistants.at(-1) as (Extract<Msg, { role: "assistant" }> & { timestamp?: number }) | undefined;
			const lastCallAt = lastA?.timestamp ? lastA.timestamp + (lastA.durationMs ?? 0) : state.lastCallAt;
			const spent = assistants.reduce((s, m) => s + (m.usage ? listCost((m as { provider?: string }).provider, m.model, m.usage) : 0), 0) + subtaskSpend.usd;
			const curId = splitRef(curInfo.ref).id;
			const latencies = assistants.filter((m) => m.model === curId && m.durationMs).slice(-5).map((m) => (m.durationMs as number) / 1000);
			const f = computeFeatures(messages, { now: Date.now(), lastCallAt, compactedSinceLastCall: compactedFlag, spentUsd: spent, latenciesCurrent: latencies });
			compactedFlag = false;
			const floor = computeFloor(policy, [...f.touchedPaths, ...f.mentionedPaths], state.floor);

			// Retries: stay on the failed model (keeps cache) unless it overflowed or is overloaded.
			if (request.reason === "retry" && request.failed) {
				const err = request.failed.message.errorMessage ?? "";
				const up = /context|overflow|too long|overloaded|unavailable|5\d\d/i.test(err) && tierRank(current.tier) < TIERS.length - 1;
				const next: Choice = up ? { tier: TIERS[tierRank(current.tier) + 1], effort: current.effort } : current;
				return finish(ctx, state, current, next, f, floor, null, up ? "retry:step_up" : "retry:same", [`retry after: ${err.slice(0, 120)}`], "retry", request.reason);
			}

			const suggestion = engine.suggest(f, current);
			const expectedOutput = Math.round(median(assistants.slice(-5).map((m) => m.usage?.output ?? 0)) ?? 1500) || 1500;
			const growth = Math.round(median(assistants.slice(-5).map((m) => (m.usage ? m.usage.input + m.usage.cacheWrite : 0))) ?? 2000) || 2000;
			const decision = decide({
				policy,
				current,
				features: f,
				suggestion,
				floor,
				callsSinceSwitch: f.callIndex - state.lastSwitchCall,
				effortChangeKeepsCache: effortKeeps(curInfo.vendor),
				estimate: (cand) => {
					const candInfo = infoFor(ctx, cand.tier);
					return estimateSwitch({
						current: curInfo,
						candidate: candInfo,
						prefixTokens: f.prefixTokens,
						newTokens: f.newTokens,
						expectedOutput,
						growthPerCall: growth,
						secondsSinceLastCall: f.secondsSinceLastCall,
						compactedSinceLastCall: f.compactedSinceLastCall,
						cacheLifetimeSec: lifetime(curInfo.vendor),
						effortChangeKeepsCache: effortKeeps(curInfo.vendor),
						sameModel: candInfo.ref === curInfo.ref,
					});
				},
			});
			return finish(ctx, state, current, decision.choice, f, decision.floor, suggestion, decision.rule, decision.trail, "call", request.reason, decision.estimate);
		},
	});

	function finish(
		ctx: ExtensionContext,
		state: RouterState,
		current: Choice,
		next: Choice,
		f: ReturnType<typeof computeFeatures>,
		floor: RouterState["floor"],
		suggestion: ReturnType<typeof engine.suggest> | null,
		rule: string,
		trail: string[],
		level: DecisionRecord["level"],
		reason: string,
		estimate: DecisionRecord["estimate"] = null,
	) {
		const switched = next.tier !== current.tier || next.effort !== current.effort;
		const m = modelFor(ctx, next.tier);
		const curRef = policy.tiers[current.tier];
		pending = {
			...baseRecord(level, reason, f.callIndex),
			engine: { name: engine.name, inputs: f, output: suggestion },
			policy: { rule, trail, floor },
			from: { model: curRef, effort: current.effort },
			to: { model: `${m.provider}/${m.id}`, effort: next.effort },
			switched,
			estimate,
		};
		pendingStartedAt = Date.now();
		const newState: RouterState = {
			current: next,
			lastSwitchCall: next.tier !== current.tier ? f.callIndex : state.lastSwitchCall,
			callIndex: f.callIndex,
			lastCallAt: state.lastCallAt,
			floor,
			spentUsd: f.spentUsd,
		};
		const changed = switched || JSON.stringify(floor) !== JSON.stringify(state.floor) || state.callIndex !== f.callIndex;
		return { model: m, thinkingLevel: next.effort, state: changed ? newState : undefined };
	}

	// Attach the usage the provider actually reported to the pending decision.
	pi.on("message_end", (event, ctx) => {
		const msg = event.message as { role: string; model?: string; provider?: string; usage?: { input: number; output: number; cacheRead: number; cacheWrite: number; cost?: { total?: number } }; durationMs?: number; stopReason?: string; thinkingLevel?: string };
		if (msg.role !== "assistant" || !pending) return;
		const u = msg.usage ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
		const rec: DecisionRecord = {
			...pending,
			actual: {
				model: `${msg.provider}/${msg.model}`,
				effort: msg.thinkingLevel,
				input: u.input,
				output: u.output,
				cacheRead: u.cacheRead,
				cacheWrite: u.cacheWrite,
				costUsd: u.cost?.total ?? 0,
				listCostUsd: listCost(msg.provider, msg.model, u),
				latencyMs: msg.durationMs ?? Date.now() - pendingStartedAt,
				stopReason: msg.stopReason ?? "",
			},
		};
		pending = null;
		trace?.decision(rec);
		recent.push(rec);
		if (recent.length > 200) recent.shift();
		if (ctx.hasUI) ctx.ui.setStatus("router", `router: ${oneLine(rec)}`);
	});

	// A compaction rewrites the prefix: treat it as a cache reset (a cheap moment to switch).
	pi.on("session_compact", (event) => {
		compactedFlag = true;
		trace?.event("compaction", { session_id: sessionId, reason: (event as { reason?: string }).reason });
	});

	pi.on("model_select", (event) => {
		const e = event as { model: { provider: string; id: string }; previousModel?: { provider: string; id: string }; source: string };
		trace?.event("model_select", { session_id: sessionId, to: `${e.model.provider}/${e.model.id}`, from: e.previousModel ? `${e.previousModel.provider}/${e.previousModel.id}` : null, source: e.source });
	});

	pi.on("session_start", async (event, ctx) => {
		sessionId = ctx.sessionManager.getSessionId();
		const sessionDir = ctx.sessionManager.getSessionDir?.();
		const dir = process.env.ROUTER_TRACE_DIR ?? (sessionDir ? join(sessionDir, "..", "router-traces") : join(homedir(), ".pi", "agent", "router-traces"));
		trace = new TraceWriter(dir);
		// Proof of loading, for Harbor runs.
		trace.event("loaded", {
			session_id: sessionId,
			reason: (event as { reason?: string }).reason,
			pi_version: PI_VERSION,
			plugin_version: PLUGIN_VERSION,
			engine: engine.name,
			policy_path: policyPath,
			policy_version: policy.version,
			policy_sha256: policySha,
			model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : null,
			mode: ctx.mode,
			cwd: ctx.cwd,
			task_id: taskId,
		});
		if (pi.getFlag("router-off") || process.env.ROUTER_OFF === "1") await routeOff(ctx, "startup flag");
		else routingOn = ctx.model?.provider === VIRTUAL_PROVIDER && ctx.model?.id === VIRTUAL_ID;
	});

	// ── receipt at the end of each task ─────────────────────────────────────
	function buildReceipt(ctx: ExtensionContext): Receipt {
		const pinned = infoFor(ctx, policy.pinned_when_off.tier);
		const mix: Receipt["modelMix"] = {};
		let cost = 0, paid = 0, read = 0, totalIn = 0, pinnedEst = 0, calls = 0;
		for (const e of ctx.sessionManager.getBranch()) {
			const m = (e as { type: string; message?: { role: string; provider: string; model: string; usage: { input: number; output: number; cacheRead: number; cacheWrite: number; cost: { total: number } } } }).message;
			if ((e as { type: string }).type !== "message" || m?.role !== "assistant" || !m.usage) continue;
			calls++;
			const key = `${m.provider}/${m.model}`;
			mix[key] ??= { calls: 0, costUsd: 0 };
			mix[key].calls++;
			const lc = listCost(m.provider, m.model, m.usage);
			mix[key].costUsd += lc;
			cost += lc;
			paid += m.usage.cost?.total ?? 0;
			read += m.usage.cacheRead;
			totalIn += m.usage.input + m.usage.cacheRead + m.usage.cacheWrite;
			pinnedEst += repriceUsage(m.usage, pinned.prices);
		}
		const switches = recent.filter((r) => r.level === "call" && r.from && r.from.model !== r.to.model).length;
		return { calls, switches, modelMix: mix, costUsd: cost + subtaskSpend.usd, paidUsd: paid + subtaskSpend.paidUsd, cacheHitRate: totalIn ? read / totalIn : 0, pinnedEstimateUsd: pinnedEst, pinnedModel: pinned.ref, subtasks: subtaskSpend.count };
	}

	pi.on("agent_settled", (_event, ctx) => {
		const r = buildReceipt(ctx);
		trace?.receipt({ session_id: sessionId, task_id: taskId, routing_on: routingOn, engine: engine.name, policy_sha256: policySha, ...r, pinned_estimate_label: "ESTIMATE: same tokens re-priced at the pinned model" });
		const text = receiptText(r);
		if (ctx.hasUI) ctx.ui.notify(text, "info");
		else console.error(text);
	});

	// ── /route: explain, switch off, switch on ─────────────────────────────
	async function routeOff(ctx: ExtensionContext, why: string) {
		const m = modelFor(ctx, policy.pinned_when_off.tier);
		const ok = await pi.setModel(m);
		if (ok) pi.setThinkingLevel(policy.pinned_when_off.effort);
		routingOn = false;
		trace?.event("routing_off", { session_id: sessionId, pinned: `${m.provider}/${m.id}`, effort: policy.pinned_when_off.effort, why, ok });
		return ok ? `Routing is OFF. Pi is pinned to ${m.provider}/${m.id} at ${policy.pinned_when_off.effort} effort. /route on to resume.` : `Could not pin ${m.provider}/${m.id}: no credentials.`;
	}

	pi.registerCommand("route", {
		description: "Explain the router's latest decisions. /route off | on | receipt | <n>",
		getArgumentCompletions: (prefix) => ["off", "on", "receipt", "10"].filter((v) => v.startsWith(prefix)).map((v) => ({ value: v, label: v })),
		handler: async (args, ctx) => {
			const a = (args ?? "").trim();
			let out: string;
			if (a === "off") out = await routeOff(ctx, "user command");
			else if (a === "on") {
				const v = ctx.modelRegistry.find(VIRTUAL_PROVIDER, VIRTUAL_ID);
				const ok = v ? await pi.setModel(v) : false;
				routingOn = ok;
				trace?.event("routing_on", { session_id: sessionId, ok });
				out = ok ? "Routing is ON (openrouter/copperline/auto)." : "Could not select the routed model.";
			} else if (a === "receipt") out = receiptText(buildReceipt(ctx));
			else {
				const n = Number.parseInt(a, 10) || 5;
				out = `Routing is ${routingOn ? "ON" : "OFF"} · engine ${engine.name} · policy v${policy.version} (${policySha})\n${explain(recent, n)}`;
			}
			if (ctx.hasUI) ctx.ui.notify(out, "info");
			else console.log(out);
		},
	});

	// ── level 2: sub-tasks ─────────────────────────────────────────────────
	if (policy.subtasks.enabled) {
		registerSubtaskTool(pi, {
			policy,
			engine,
			infoFor,
			modelFor,
			getTrace: () => trace,
			baseRecord: (callIndex) => baseRecord("subtask", "delegate", callIndex),
			onSpend: (usd, paidUsd) => {
				subtaskSpend.usd += usd;
				subtaskSpend.paidUsd += paidUsd;
				subtaskSpend.count++;
			},
			count: () => subtaskSpend.count,
			pushRecent: (r) => recent.push(r),
			tierOfRef,
		});
	}
}

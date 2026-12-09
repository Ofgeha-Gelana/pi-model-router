// Switch pricing. Before any change of model or effort, estimate the next call's cost
// if we stay and if we switch, from the prefix size, cache warmth and catalog prices
// (including the cache-write premium). Logged with every decision and checked later
// against the cached/uncached token counts the provider reported.

import type { CostEstimate, ModelInfo, Prices } from "./types.ts";

const M = 1_000_000;

/** Price per token of writing a new cache entry. 0 in Pi's catalog = no premium (bills as input). */
export const writeRate = (p: Prices) => (p.cacheWrite > 0 ? p.cacheWrite : p.input) / M;
export const readRate = (p: Prices) => (p.cacheRead > 0 ? p.cacheRead : p.input) / M;

export interface PriceInput {
	current: ModelInfo;
	candidate: ModelInfo;
	/** Tokens resent as the cacheable prefix. */
	prefixTokens: number;
	/** Tokens appended since the last call. */
	newTokens: number;
	/** Expected output tokens of the next call (rolling mean). */
	expectedOutput: number;
	/** Tokens a steady-state later call adds to the prefix. */
	growthPerCall: number;
	secondsSinceLastCall: number | null;
	compactedSinceLastCall: boolean;
	cacheLifetimeSec: number;
	/** Candidate is the same model with a different effort and the vendor keeps the cache across it. */
	effortChangeKeepsCache: boolean;
	sameModel: boolean;
}

export function isCacheWarm(secondsSinceLastCall: number | null, compacted: boolean, lifetimeSec: number): boolean {
	return secondsSinceLastCall !== null && !compacted && secondsSinceLastCall < lifetimeSec;
}

export function estimateSwitch(x: PriceInput): CostEstimate {
	const warm = isCacheWarm(x.secondsSinceLastCall, x.compactedSinceLastCall, x.cacheLifetimeSec);
	const keeps = x.sameModel && x.effortChangeKeepsCache;
	const cur = x.current.prices;
	const cand = x.candidate.prices;
	const out = (p: Prices) => (x.expectedOutput * p.output) / M;

	// Stay: warm prefix reads at the cache-read rate; new tokens are written to cache.
	const stayUsd = warm
		? x.prefixTokens * readRate(cur) + x.newTokens * writeRate(cur) + out(cur)
		: (x.prefixTokens + x.newTokens) * writeRate(cur) + out(cur);

	// Switch: a different model (or an effort change the vendor treats as a new prefix)
	// rebuilds the whole cache at its write rate.
	const switchUsd =
		keeps && warm
			? x.prefixTokens * readRate(cand) + x.newTokens * writeRate(cand) + out(cand)
			: (x.prefixTokens + x.newTokens) * writeRate(cand) + out(cand);

	// Steady state afterwards: both sides warm, reading a prefix of the same size.
	const nextPrefix = x.prefixTokens + x.newTokens + x.expectedOutput;
	const perCall = (p: Prices) => nextPrefix * readRate(p) + x.growthPerCall * writeRate(p) + out(p);
	const stayPerCallUsd = perCall(cur);
	const switchPerCallUsd = perCall(cand);

	const premium = switchUsd - stayUsd;
	const savingPerCall = stayPerCallUsd - switchPerCallUsd;
	let paybackCalls: number | null;
	if (premium <= 0) paybackCalls = 0;
	else if (savingPerCall <= 0) paybackCalls = null;
	else paybackCalls = Math.ceil(premium / savingPerCall);

	return {
		stayUsd: round(stayUsd),
		switchUsd: round(switchUsd),
		stayPerCallUsd: round(stayPerCallUsd),
		switchPerCallUsd: round(switchPerCallUsd),
		cacheWarm: warm,
		candidateKeepsCache: keeps,
		prefixTokens: x.prefixTokens,
		paybackCalls,
	};
}

/** Cost of a call as actually billed, re-priced at a given model's catalog rates. */
export function repriceUsage(u: { input: number; output: number; cacheRead: number; cacheWrite: number }, p: Prices): number {
	return (u.input * p.input + u.output * p.output + u.cacheRead * (p.cacheRead || p.input) + u.cacheWrite * (p.cacheWrite || p.input)) / M;
}

const round = (n: number) => Math.round(n * 1e6) / 1e6;

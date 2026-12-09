// Shared types. Pure data, no Pi imports, so the decision logic can be unit-tested
// and replayed offline against recorded traces.

export const TIERS = ["cheap", "mid", "strong"] as const;
export type Tier = (typeof TIERS)[number];

export const EFFORTS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];

export interface Choice {
	tier: Tier;
	effort: Effort;
}

/** Prices in USD per million tokens, as Pi's model catalog reports them. */
export interface Prices {
	input: number;
	output: number;
	cacheRead: number;
	/** 0 in the catalog means "no write premium": writes bill at the input price (OpenAI-style). */
	cacheWrite: number;
}

export interface ModelInfo {
	/** "provider/id" as Pi resolves it, e.g. "openrouter/openai/gpt-5-mini". */
	ref: string;
	/** Upstream vendor that owns the cache, e.g. "anthropic", "openai". */
	vendor: string;
	prices: Prices;
}

/** Signals computed from the session itself. Never from free text alone. */
export interface Features {
	callIndex: number;
	/** Tokens the next request resends (the cacheable prefix), from the last reported usage. */
	prefixTokens: number;
	/** Rough estimate of tokens appended since the last call (tool results, user text). */
	newTokens: number;
	failedCommandsInARow: number;
	failingTestRunsAfterEdit: number;
	sameFileEditsLast10: number;
	callsWithoutProgress: number;
	cleanCallsInARow: number;
	lastTestRun: "pass" | "fail" | "none";
	editsSoFar: number;
	toolErrorRateLast10: number;
	/** Paths the agent read, edited, or ran tools against. */
	touchedPaths: string[];
	/** Paths mentioned in the user's task text. May only RAISE floors. */
	mentionedPaths: string[];
	taskChars: number;
	/** Keyword hints from the task text. Engine input only; never used for floors-down. */
	taskHints: string[];
	secondsSinceLastCall: number | null;
	compactedSinceLastCall: boolean;
	spentUsd: number;
	medianLatencySecCurrent: number | null;
}

export interface EngineSuggestion {
	engine: string;
	tier: Tier;
	effort: Effort;
	/** 0..1 */
	confidence: number;
	rationale: string;
}

export interface CostEstimate {
	/** USD for the next call if we stay on the current model and effort. */
	stayUsd: number;
	/** USD for the next call on the candidate model and effort. */
	switchUsd: number;
	/** Steady-state USD per call afterwards, staying vs switched. */
	stayPerCallUsd: number;
	switchPerCallUsd: number;
	cacheWarm: boolean;
	/** Whether the candidate keeps the current cache (same model, effort change the vendor tolerates). */
	candidateKeepsCache: boolean;
	prefixTokens: number;
	/** Calls until the switch premium is recovered; null if it never is. */
	paybackCalls: number | null;
}

export interface PolicyDecision {
	choice: Choice;
	/** The rule that settled the outcome, in plain words-friendly id form. */
	rule: string;
	/** Every rule that touched the outcome, in order. */
	trail: string[];
	floor: Choice & { reasons: string[] };
	switched: boolean;
	estimate: CostEstimate | null;
}

/** Router state Pi stores on the session branch. Must stay JSON-serialisable. */
export interface RouterState {
	current: Choice;
	lastSwitchCall: number;
	callIndex: number;
	lastCallAt: number | null;
	floor: Choice & { reasons: string[] };
	spentUsd: number;
}

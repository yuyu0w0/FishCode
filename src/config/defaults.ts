import type { RunLimits } from "../shared/runs.ts";

export const DEEPSEEK_MODELS = ["deepseek-flash", "deepseek-v4-pro"] as const;
export const REASONING_EFFORTS = ["low", "high", "max"] as const;

export type DeepSeekModel = (typeof DEEPSEEK_MODELS)[number];
export type ThinkingMode = "enabled" | "disabled";
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

export interface ModelConfig {
	readonly apiKey: string;
	readonly baseURL: string;
	readonly model: DeepSeekModel;
	readonly contextWindow: number;
	/** null uses the official default for the request's thinking mode; see defaultMaxOutputTokens. */
	readonly maxOutputTokens: number | null;
	/** Longest wait from sending the request until the first streamed chunk arrives. */
	readonly firstChunkTimeoutMs: number;
	/** Longest gap between two consecutive streamed chunks. */
	readonly streamIdleTimeoutMs: number;
	readonly maxRetries: number;
	readonly retryBaseDelayMs: number;
	readonly retryMaxDelayMs: number;
	readonly retryJitterMaxMs: number;
	readonly thinking: ThinkingMode;
	readonly reasoningEffort: ReasoningEffort;
}

export type ModelPreferences = Pick<ModelConfig, "model" | "thinking" | "reasoningEffort">;

export function effectiveEffort({ thinking, reasoningEffort }: ModelPreferences) {
	return thinking === "disabled" ? "off" : reasoningEffort;
}

export interface ToolsConfig {
	readonly maxConcurrency: number;
	readonly readDefaultLines: number;
	readonly readMaxOutputBytes: number;
	readonly bashDefaultTimeoutMs: number;
	readonly bashMaxTimeoutMs: number;
	readonly bashPath: string | null;
}

export interface ContextConfig {
	readonly contextSafetyMarginTokens: number;
	readonly keepRecentTokens: number;
	readonly summaryMaxOutputTokens: number;
	readonly maxSummaryCallsPerPrepare: number;
}

export interface ResolvedConfig {
	readonly model: ModelConfig;
	readonly preferenceOverrides: readonly { field: keyof ModelPreferences; source: string }[];
	readonly tools: ToolsConfig;
	readonly run: RunLimits;
	readonly context: ContextConfig;
}

export type ConfigEnvironment = Readonly<Record<string, string | undefined>>;

// Directory name only; no home resolution or filesystem access happens in F0.
export const DEFAULT_STATE_DIRECTORY_NAME = ".fishcode";

// DeepSeek 官方模型列表：https://api-docs.deepseek.com/api/list-models/
export const DEEPSEEK_CONTEXT_WINDOWS = {
	"deepseek-flash": 1_048_576,
	"deepseek-v4-pro": 1_048_576,
} as const satisfies Record<DeepSeekModel, number>;

/** Official max_tokens upper bound for DeepSeek Chat Completions (checked 2026-10-29). */
export const MAX_OUTPUT_TOKENS_LIMIT = 393216;

/** Largest delay accepted by Node.js timers. */
export const MAX_TIMEOUT_MS = 2147483647;

/** Official max_tokens defaults per mode (checked 2026-10-29): 8K without thinking, 64K with thinking, 128K at max effort. */
export function defaultMaxOutputTokens(thinking: ThinkingMode, reasoningEffort: ReasoningEffort): number {
	if (thinking === "disabled") return 8192;
	return reasoningEffort === "max" ? 131072 : 65536;
}

// 上下文窗口随模型选择，API Key 由用户提供。
export const MODEL_DEFAULTS = {
	baseURL: "https://api.deepseek.com",
	model: "deepseek-flash",
	maxOutputTokens: null,
	firstChunkTimeoutMs: 120000,
	streamIdleTimeoutMs: 60000,
	maxRetries: 0,
	retryBaseDelayMs: 1000,
	retryMaxDelayMs: 10000,
	retryJitterMaxMs: 250,
	thinking: "enabled",
	reasoningEffort: "high",
} as const satisfies Omit<ModelConfig, "apiKey" | "contextWindow">;

export const TOOLS_DEFAULTS = {
	maxConcurrency: 4,
	readDefaultLines: 200,
	readMaxOutputBytes: 32768,
	bashDefaultTimeoutMs: 120000,
	bashMaxTimeoutMs: 600000,
	bashPath: null,
} as const satisfies ToolsConfig;

export const RUN_DEFAULTS = {
	maxTurns: 30,
	maxToolCalls: 100,
	maxDurationMs: 600000,
} as const satisfies RunLimits;

export const CONTEXT_DEFAULTS = {
	contextSafetyMarginTokens: 2048,
	keepRecentTokens: 20000,
	summaryMaxOutputTokens: 2048,
	maxSummaryCallsPerPrepare: 4,
} as const satisfies ContextConfig;

import type { AppError, StopReason } from "./errors.ts";
import type { ModelFinishReason, TokenUsage } from "./messages.ts";
import type { ToolResult } from "./tools.ts";

export interface RunLimits {
	readonly maxTurns: number;
	readonly maxToolCalls: number;
	/** Checked only at checkpoints; never an active Run expiry timer. */
	readonly maxDurationMs: number;
}

export type RunStatus = "running" | "stopping" | "closing" | "finished";

export interface RunState {
	readonly sessionId: string;
	readonly runId: string;
	readonly status: RunStatus;
	readonly turnCount: number;
	readonly toolCallCount: number;
	readonly startedAt: string;
}

export interface SteerMessage {
	readonly steerId: string;
	readonly content: string;
	readonly receivedAt: string;
}

export type SteerReceipt =
	| {
			readonly steerId: string;
			readonly runId: string;
			readonly accepted: true;
			readonly rejectReason: null;
	  }
	| {
			readonly steerId: string;
			readonly runId: string | null;
			readonly accepted: false;
			readonly rejectReason: "run_finishing" | "run_stopping" | "no_active_run";
	  };

export interface RunResult {
	readonly sessionId: string;
	readonly runId: string;
	readonly stopReason: StopReason;
	readonly modelFinishReason: ModelFinishReason | null;
	readonly finalMessageId: string | null;
	readonly usage: TokenUsage;
	readonly usageIncomplete: boolean;
	/** 已尝试的主请求和摘要请求总数。 */
	readonly modelAttemptCount: number;
	readonly toolResults: readonly ToolResult[];
	readonly unappliedSteers: readonly SteerMessage[];
	readonly error: AppError | null;
	readonly startedAt: string;
	readonly finishedAt: string;
	readonly durationMs: number;
}

/** Implementations are supplied by later modules; F0 only declares the boundary. */
export interface Clock {
	/** Monotonic milliseconds, used for elapsed time and checkpoint limits. */
	nowMs(): number;
	/** ISO 8601 UTC wall time, used for stored records. */
	nowIso(): string;
	sleep(delayMs: number, signal: AbortSignal): Promise<void>;
}

import type { AppError } from "./errors.ts";
import type { ModelFinishReason, TokenUsage } from "./messages.ts";
import type { RunLimits, RunResult, SteerMessage } from "./runs.ts";
import type { SessionRecovery } from "./sessions.ts";
import type { ToolResult } from "./tools.ts";

export type RequestPurpose = "agent" | "summary";
export type ModelDeltaChannel = "content" | "reasoningContent" | "argumentsJson";

export interface ToolStart {
	readonly toolCallId: string;
	readonly toolName: string;
	readonly path?: string;
	readonly offset?: number;
	readonly limit?: number;
	readonly command?: string;
}

interface EventPayloads {
	session_recovery: SessionRecovery;
	run_start: { readonly limits: RunLimits };
	run_end: { readonly result: RunResult };
	/** 只计入已提交消息的本地估算增量。用量为当前运行累计值。 */
	context_update: {
		readonly addedTokens: number;
		readonly totals: Pick<RunResult, "usage" | "usageIncomplete"> | null;
	};
	turn_start: { readonly turnIndex: number };
	turn_end: {
		readonly turnIndex: number;
		readonly requestId?: string;
		readonly finishReason: ModelFinishReason | null;
		/** 已提交的回答，供界面补齐缺失的增量。 */
		readonly content?: string;
		readonly reasoningContent?: string;
	};
	model_delta: {
		readonly requestId: string;
		readonly purpose?: RequestPurpose;
		readonly attemptId: string;
		readonly channel: ModelDeltaChannel;
		readonly text: string;
	};
	model_retry: {
		readonly requestId: string;
		readonly attemptId: string;
		readonly nextAttemptId: string;
		readonly delayMs: number;
		readonly error: AppError;
	};
	model_end: {
		readonly requestId: string;
		readonly attemptId: string;
		readonly purpose: RequestPurpose;
		readonly finishReason: ModelFinishReason | null;
		readonly usage: TokenUsage;
	};
	tool_start: ToolStart;
	tool_update: { readonly toolCallId: string; readonly content: string };
	tool_end: { readonly result: ToolResult };
	steer_queued: { readonly steer: SteerMessage };
	steer_applied: { readonly steerId: string; readonly messageId: string };
	compaction_start: { readonly historyVersion: number; readonly estimatedInputTokens: number };
	compaction_end: {
		readonly checkpointId: string | null;
		readonly estimatedInputTokensBefore: number;
		readonly estimatedInputTokensAfter: number | null;
		readonly usage: TokenUsage;
		readonly error: AppError | null;
	};
}

export type AgentEvent = {
	[Type in keyof EventPayloads]: {
		readonly sessionId: string;
		readonly runId: string;
		readonly seq: number;
		readonly type: Type;
		readonly timestamp: string;
		readonly payload: EventPayloads[Type];
	};
}[keyof EventPayloads];

export interface EventSink {
	publish(event: AgentEvent): Promise<void>;
}

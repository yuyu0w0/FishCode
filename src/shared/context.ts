import type { ModelRequest, ModelResponse, ModelTool } from "../model/types.ts";
import type { AppError, JsonObject } from "./errors.ts";
import type { Message } from "./messages.ts";

export interface ContextCheckpoint {
	readonly checkpointId: string;
	readonly historyVersion: number;
	/** 摘要覆盖的连续历史前缀末尾。其间尚待响应的用户消息仍保留原文。 */
	readonly coveredThroughMessageId: string;
	readonly summary: string;
	readonly createdAt: string;
}

export interface HistorySnapshot {
	readonly sessionId: string;
	readonly historyVersion: number;
	readonly messages: readonly Message[];
	readonly checkpoint: ContextCheckpoint | null;
}

export interface ContextResult {
	/** 摘要已覆盖但仍待回答的用户原文，最终答复提交后不再占用输入预算。 */
	readonly coveredPendingTokens?: number;
	readonly historyVersion: number;
	readonly messages: readonly Message[];
	readonly checkpoint: ContextCheckpoint | null;
	readonly estimatedInputTokens: number;
	readonly inputBudgetTokens: number;
}

/** 预算与主模型请求使用同一组模型参数和工具声明。 */
export interface ContextRequest
	extends Pick<ModelRequest, "model" | "thinking" | "reasoningEffort" | "maxOutputTokens"> {
	readonly tools: readonly ModelTool[];
}

export interface ContextManager {
	/** snapshot 首条是本轮系统提示词，其后是已提交的会话历史。 */
	prepare(snapshot: HistorySnapshot, request: ContextRequest, signal: AbortSignal): Promise<ContextResult>;
	/** 用全量估算预览候选检查点，保留已提交上下文的用量基准。 */
	preview(snapshot: HistorySnapshot, request: ContextRequest, signal: AbortSignal): Promise<ContextResult>;
	/** 助手消息提交后，传入实际发送的主模型请求。 */
	observe(sessionId: string, checkpointId: string | null, request: ModelRequest, response: ModelResponse): void;
	invalidate(sessionId: string): void;
}

export class ContextPreparationError extends Error implements AppError {
	readonly code: "config_error" | "context_error";
	readonly retryable = false;
	readonly details: JsonObject | null;

	constructor(code: "config_error" | "context_error", message: string, details: JsonObject | null = null) {
		super(message);
		this.name = "ContextPreparationError";
		this.code = code;
		this.details = details;
	}
}

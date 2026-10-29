import type { DeepSeekModel, ReasoningEffort, ThinkingMode } from "../config/defaults.ts";
import type { AppError } from "../shared/errors.ts";
import type { AgentEvent, RequestPurpose } from "../shared/events.ts";
import type { AssistantMessage, Message, ModelFinishReason, TokenUsage } from "../shared/messages.ts";
import type { ToolDefinition } from "../shared/tools.ts";

export type ModelTool = Pick<ToolDefinition, "toolName" | "description" | "parametersSchema">;

export interface ModelRequest {
	readonly requestId: string;
	readonly purpose?: RequestPurpose;
	readonly model?: DeepSeekModel;
	readonly messages: readonly Message[];
	readonly tools?: readonly ModelTool[];
	readonly thinking?: ThinkingMode;
	readonly reasoningEffort?: ReasoningEffort;
	/** Explicit max_tokens (1–393216); omitted uses the official default for the effective thinking mode. */
	readonly maxOutputTokens?: number;
}

export interface ModelResponse {
	readonly message: AssistantMessage;
	readonly finishReason: ModelFinishReason | null;
	readonly usage: TokenUsage;
	readonly usageIncomplete: boolean;
}

export type ModelEvent = {
	[Type in "model_delta" | "model_end"]: Pick<Extract<AgentEvent, { type: Type }>, "type" | "payload">;
}["model_delta" | "model_end"];

export interface GenerateOptions {
	readonly signal?: AbortSignal;
	readonly onEvent?: (event: ModelEvent) => void | Promise<void>;
}

export interface ModelClient {
	generate(request: ModelRequest, options?: GenerateOptions): Promise<ModelResponse>;
}

export interface DeepSeekClientOptions {
	readonly apiKey: string;
	readonly baseURL?: string;
	/** Wait from sending the request until the first streamed chunk; also bounds the SDK's header wait. */
	readonly firstChunkTimeoutMs?: number;
	/** Longest gap between streamed chunks; time spent awaiting onEvent observers is not counted. */
	readonly streamIdleTimeoutMs?: number;
	readonly fetch?: typeof globalThis.fetch;
}

/** Partial output is diagnostic only. Failed calls never expose executable tool calls. */
export class ModelRequestError extends Error implements AppError {
	readonly code: AppError["code"];
	readonly retryable: boolean;
	readonly details: AppError["details"];
	readonly partial: ModelResponse | null;

	constructor(error: AppError, partial: ModelResponse | null = null) {
		super(error.message);
		this.name = "ModelRequestError";
		this.code = error.code;
		this.retryable = error.retryable;
		this.details = error.details;
		this.partial = partial;
	}
}

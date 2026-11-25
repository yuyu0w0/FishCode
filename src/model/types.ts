import type { DeepSeekModel, ReasoningEffort, ThinkingMode } from "../config/defaults.ts";
import type { AppError } from "../shared/errors.ts";
import type { AgentEvent, RequestPurpose } from "../shared/events.ts";
import type { AssistantMessage, Message, ModelFinishReason, TokenUsage } from "../shared/messages.ts";
import type { ToolDefinition } from "../shared/tools.ts";

/** 仅向模型暴露工具名称、说明和参数结构，不暴露执行能力。 */
export type ModelTool = Pick<ToolDefinition, "toolName" | "description" | "parametersSchema">;

/** 与提供方字段解耦的模型请求；适配器负责填充默认值和协议转换。 */
export interface ModelRequest {
	readonly requestId: string;
	readonly purpose?: RequestPurpose;
	readonly model?: DeepSeekModel;
	readonly messages: readonly Message[];
	readonly tools?: readonly ModelTool[];
	readonly thinking?: ThinkingMode;
	readonly reasoningEffort?: ReasoningEffort;
	/** 显式指定 max_tokens（1～393216）；省略时按实际思考模式与强度选择默认值。 */
	readonly maxOutputTokens?: number;
}

/** 模型回复和用量快照；错误中的部分结果也使用此结构。 */
export interface ModelResponse {
	readonly message: AssistantMessage;
	readonly finishReason: ModelFinishReason | null;
	readonly usage: TokenUsage;
	/** 任一用量字段缺失时为 true；缺失值保留为 null。 */
	readonly usageIncomplete: boolean;
}

/** 客户端只发布模型增量和结束事件；会话、运行及序号信息由上层补充。 */
export type ModelEvent = {
	[Type in "model_delta" | "model_end"]: Pick<Extract<AgentEvent, { type: Type }>, "type" | "payload">;
}["model_delta" | "model_end"];

export interface GenerateOptions {
	readonly signal?: AbortSignal;
	/** 在本次请求的首次失败确定后同步通知，随后仍需等待 generate 收尾。 */
	readonly onFailure?: (error: AppError) => void;
	/** 按顺序等待回调完成；回调等待期间不计入流空闲超时。 */
	readonly onEvent?: (event: ModelEvent) => void | Promise<void>;
}

export interface ModelClient {
	generate(request: ModelRequest, options?: GenerateOptions): Promise<ModelResponse>;
}

export interface DeepSeekClientOptions {
	readonly apiKey: string;
	readonly baseURL?: string;
	/** 从发送请求到首个流式分片的最长等待时间，同时用于限制 SDK 等待响应头的时间。 */
	readonly firstChunkTimeoutMs?: number;
	/** 等待后续流式分片的最长空闲时间，不计入处理分片和等待 onEvent 回调的时间。 */
	readonly streamIdleTimeoutMs?: number;
	/** 可注入传输实现，便于离线测试拦截请求并返回本地响应。 */
	readonly fetch?: typeof globalThis.fetch;
}

/** 部分输出仅供诊断；失败调用不暴露可执行的工具调用。 */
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

import type {
	ChatCompletionAssistantMessageParam,
	ChatCompletionCreateParamsStreaming,
} from "openai/resources/chat/completions";
import { defaultMaxOutputTokens, MAX_OUTPUT_TOKENS_LIMIT, MODEL_DEFAULTS } from "../config/defaults.ts";
import type { Message, ModelFinishReason, TokenUsage } from "../shared/messages.ts";
import { type ModelRequest, ModelRequestError } from "./types.ts";

/** 在 SDK 的流式请求类型上补充 DeepSeek 专用的思考开关。 */
export type DeepSeekRequest = ChatCompletionCreateParamsStreaming & {
	thinking: { type: "enabled" | "disabled" };
};

/** 提供方响应不符合预期协议时，统一抛出不可重试的协议错误。 */
export function protocolError(message: string): never {
	throw new ModelRequestError({ code: "protocol_error", message, retryable: false, details: null });
}

/** 本地请求参数无效属于调用方配置错误，在发起网络请求前拒绝。 */
export function configError(field: string, message: string): never {
	throw new ModelRequestError({ code: "config_error", message, retryable: false, details: { field } });
}

/** 外部数据先作为 unknown 接收，确认为非空且非数组的对象后再读取字段。 */
function record(value: unknown): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) protocolError("Expected a JSON object");
	return value as Record<string, unknown>;
}

/** 校验共享请求并映射为 DeepSeek 字段；始终使用流式响应并请求用量信息。 */
export function buildDeepSeekRequest(request: ModelRequest): DeepSeekRequest {
	const model = request.model ?? MODEL_DEFAULTS.model;
	// 摘要请求关闭思考并移除工具声明，正文请求使用调用方配置或默认值。
	const thinking = request.purpose === "summary" ? "disabled" : (request.thinking ?? MODEL_DEFAULTS.thinking);
	const effort = request.reasoningEffort ?? MODEL_DEFAULTS.reasoningEffort;
	if (model !== "deepseek-flash" && model !== "deepseek-v4-pro") configError("model", "Unsupported DeepSeek model");
	if (thinking !== "enabled" && thinking !== "disabled") configError("thinking", "Unsupported thinking mode");
	if (effort !== "low" && effort !== "high" && effort !== "max")
		configError("reasoningEffort", "Unsupported reasoning effort");
	if (request.purpose !== undefined && request.purpose !== "agent" && request.purpose !== "summary")
		configError("purpose", "Unsupported request purpose");
	const maxTokens = request.maxOutputTokens ?? defaultMaxOutputTokens(thinking, effort);
	if (!Number.isSafeInteger(maxTokens) || maxTokens <= 0 || maxTokens > MAX_OUTPUT_TOKENS_LIMIT)
		configError("maxOutputTokens", `maxOutputTokens must be an integer from 1 to ${MAX_OUTPUT_TOKENS_LIMIT}`);
	if (typeof request.requestId !== "string" || !request.requestId.trim())
		configError("requestId", "requestId is required");
	if (!Array.isArray(request.messages) || request.messages.length === 0)
		configError("messages", "messages must not be empty");
	const tools = request.purpose === "summary" ? [] : (request.tools ?? []);
	const names = new Set<string>();
	for (const tool of tools) {
		if (names.has(tool.toolName)) configError("tools", "Duplicate tool declaration");
		names.add(tool.toolName);
	}
	return {
		model,
		stream: true,
		stream_options: { include_usage: true },
		max_tokens: maxTokens,
		thinking: { type: thinking },
		...(thinking === "enabled" ? { reasoning_effort: effort } : {}),
		...(tools.length
			? {
					tools: tools.map((tool) => ({
						type: "function" as const,
						function: {
							name: tool.toolName,
							description: tool.description,
							parameters: { ...tool.parametersSchema },
						},
					})),
				}
			: {}),
		messages: request.messages.map((message: Message) => {
			switch (message.role) {
				case "system":
				case "user":
					return { role: message.role, content: message.content };
				case "tool":
					return { role: "tool", tool_call_id: message.toolCallId, content: message.content };
				case "assistant": {
					const assistant: ChatCompletionAssistantMessageParam & { reasoning_content?: string } = {
						role: "assistant",
						content: message.content,
					};
					// 携带工具声明时回传历史思考内容；缺失时传空字符串。
					if (tools.length) assistant.reasoning_content = message.reasoningContent ?? "";
					if (message.toolCalls.length)
						assistant.tool_calls = message.toolCalls.map((call) => ({
							id: call.toolCallId,
							type: "function",
							function: { name: call.toolName, arguments: call.argumentsJson },
						}));
					return assistant;
				}
				default:
					return configError("messages", "Unsupported message role");
			}
		}),
	};
}

function counter(usage: Record<string, unknown>, key: string): number | null {
	const value = usage[key];
	if (value === undefined || value === null) return null;
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
		protocolError("Invalid token usage counter");
	return value;
}

/** 将提供方用量字段映射为共享字段；缺失值保留 null，非法计数直接拒绝。 */
export function parseDeepSeekUsage(value: unknown): TokenUsage {
	const usage = value === undefined || value === null ? {} : record(value);
	return {
		inputTokens: counter(usage, "prompt_tokens"),
		outputTokens: counter(usage, "completion_tokens"),
		totalTokens: counter(usage, "total_tokens"),
		cacheHitTokens: counter(usage, "prompt_cache_hit_tokens"),
		cacheMissTokens: counter(usage, "prompt_cache_miss_tokens"),
	};
}

/** 单个工具调用的分片；index 用于在客户端合并交错到达的调用。 */
interface ToolDelta {
	index: number;
	id?: string;
	name?: string;
	argumentsJson?: string;
}

/** 校验单个分片的候选、文本、工具和结束原因；仅返回增量，不在此处累积。 */
export function parseDeepSeekChunk(value: unknown): {
	content: string | null;
	reasoningContent: string | null;
	toolCalls: ToolDelta[];
	finishReason: ModelFinishReason | null;
	usage: TokenUsage | null;
} {
	const chunk = record(value);
	const usage = chunk.usage == null ? null : parseDeepSeekUsage(chunk.usage);
	if (!Array.isArray(chunk.choices)) protocolError("Missing completion choices");
	// 提供方可以在正文结束后单独发送用量分片，此时 choices 为空。
	if (chunk.choices.length === 0 && usage !== null) {
		return { content: null, reasoningContent: null, toolCalls: [], finishReason: null, usage };
	}
	if (chunk.choices.length !== 1) protocolError("Expected one completion choice");
	const choice = record(chunk.choices[0]);
	if (choice.index !== 0) protocolError("Unexpected completion choice index");
	const delta = record(choice.delta);
	let finishReason: ModelFinishReason | null = null;
	const reason = choice.finish_reason;
	if (reason != null) {
		if (typeof reason !== "string") protocolError("Invalid completion finish reason");
		switch (reason) {
			case "stop":
			case "tool_calls":
			case "length":
			case "content_filter":
			case "insufficient_system_resource":
			case "aborted":
				finishReason = reason;
				break;
			default:
				protocolError("Unknown completion finish reason");
		}
	}
	for (const key of ["content", "reasoning_content"]) {
		if (delta[key] != null && typeof delta[key] !== "string") protocolError("Invalid completion text delta");
	}
	if (delta.tool_calls != null && !Array.isArray(delta.tool_calls)) protocolError("Invalid tool deltas");
	const toolCalls: ToolDelta[] = [];
	if (Array.isArray(delta.tool_calls))
		for (const value of delta.tool_calls) {
			const call = record(value);
			if (typeof call.index !== "number" || !Number.isSafeInteger(call.index) || call.index < 0)
				protocolError("Invalid tool index");
			if (call.type !== undefined && call.type !== "function") protocolError("Unsupported tool call type");
			const fn = call.function === undefined ? {} : record(call.function);
			if (call.id !== undefined && (typeof call.id !== "string" || !call.id)) protocolError("Invalid tool call ID");
			if (fn.name !== undefined && (typeof fn.name !== "string" || !fn.name)) protocolError("Invalid tool name");
			if (fn.arguments !== undefined && typeof fn.arguments !== "string") protocolError("Invalid tool arguments delta");
			toolCalls.push({
				index: call.index,
				...(typeof call.id === "string" ? { id: call.id } : {}),
				...(typeof fn.name === "string" ? { name: fn.name } : {}),
				...(typeof fn.arguments === "string" ? { argumentsJson: fn.arguments } : {}),
			});
		}
	return {
		content: typeof delta.content === "string" ? delta.content : null,
		reasoningContent: typeof delta.reasoning_content === "string" ? delta.reasoning_content : null,
		toolCalls,
		finishReason,
		usage,
	};
}

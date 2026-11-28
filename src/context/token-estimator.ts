import { createHash } from "node:crypto";
import { MODEL_DEFAULTS } from "../config/defaults.ts";
import type { ModelRequest, ModelResponse } from "../model/types.ts";
import type { Message } from "../shared/messages.ts";

export interface TokenEstimatorInput
	extends Pick<ModelRequest, "messages" | "tools" | "model" | "thinking" | "reasoningEffort" | "purpose"> {
	readonly sessionId: string;
	/** 当前已提交的摘要检查点；没有摘要时为 null。 */
	readonly checkpointId: string | null;
}

export interface TokenEstimate {
	readonly tokens: number;
	readonly source: "mixed" | "usage-plus-tail";
	readonly usageTokens: number;
	readonly estimatedTokens: number;
}

interface UsageBaseline {
	readonly messageCount: number;
	readonly throughMessageId: string;
	readonly fingerprint: string;
	readonly tokens: number;
}

const HAN = /\p{Script=Han}/u;

/** 按码点累加十分之一 token，保留原始空白和换行，避免浮点取整误差。 */
function textTenths(text: string): number {
	let tenths = 0;
	for (const character of text) tenths += HAN.test(character) ? 6 : 3;
	return tenths;
}

/** 固定混合估算：汉字约 0.6，其余码点约 0.3；不是精确计数或上界。 */
export function estimateTextTokens(text: string): number {
	return Math.ceil(textTenths(text) / 10);
}

/** 整条消息只取整一次；参数保持原始字符串，不解析或再次 JSON 转义。 */
export function estimateMessageTokens(message: Message): number {
	let tenths = textTenths(message.content ?? "");
	if (message.role === "assistant") {
		// 即使无工具时适配器省略思考字段，这里仍保守计入，不修改历史。
		tenths += textTenths(message.reasoningContent ?? "");
		for (const call of message.toolCalls) {
			tenths += textTenths(call.toolName) + textTenths(call.argumentsJson);
		}
	}
	return Math.ceil(tenths / 10);
}

function modelTools(input: TokenEstimatorInput) {
	return (input.purpose === "summary" ? [] : (input.tools ?? [])).map((tool) => ({
		type: "function",
		function: { name: tool.toolName, description: tool.description, parameters: tool.parametersSchema },
	}));
}

/** 只保留内容指纹，不缓存历史正文；工具关联 ID 参与校验，内部时间戳不参与。 */
function fingerprint(input: TokenEstimatorInput, messages: readonly Message[]): string {
	const thinking = input.thinking ?? MODEL_DEFAULTS.thinking;
	const prefix = {
		sessionId: input.sessionId,
		checkpointId: input.checkpointId,
		model: input.model ?? MODEL_DEFAULTS.model,
		thinking,
		reasoningEffort: thinking === "disabled" ? null : (input.reasoningEffort ?? MODEL_DEFAULTS.reasoningEffort),
		tools: modelTools(input),
		messages: messages.map((message) => {
			switch (message.role) {
				case "assistant":
					return {
						role: message.role,
						content: message.content,
						reasoningContent: message.reasoningContent,
						toolCalls: message.toolCalls.map(({ toolCallId, toolName, argumentsJson }) => ({
							toolCallId,
							toolName,
							argumentsJson,
						})),
					};
				case "tool":
					return { role: message.role, content: message.content, toolCallId: message.toolCallId };
				default:
					return { role: message.role, content: message.content };
			}
		}),
	};
	return createHash("sha256").update(JSON.stringify(prefix)).digest("hex");
}

/** 每会话持有一个实例；预算、历史配对和检查点持久化由 ContextManager/Loop 负责。 */
export class TokenEstimator {
	private baseline: UsageBaseline | null = null;

	estimate(input: TokenEstimatorInput): TokenEstimate {
		const baseline = input.purpose === "summary" ? null : this.baseline;
		if (baseline) {
			const prefix = input.messages.slice(0, baseline.messageCount);
			if (
				prefix.length === baseline.messageCount &&
				prefix.at(-1)?.messageId === baseline.throughMessageId &&
				fingerprint(input, prefix) === baseline.fingerprint
			) {
				const estimatedTokens = input.messages
					.slice(baseline.messageCount)
					.reduce((total, message) => total + estimateMessageTokens(message), 0);
				return {
					tokens: baseline.tokens + estimatedTokens,
					source: "usage-plus-tail",
					usageTokens: baseline.tokens,
					estimatedTokens,
				};
			}
			this.invalidate();
		}
		const estimatedTokens =
			input.messages.reduce((total, message) => total + estimateMessageTokens(message), 0) +
			modelTools(input).reduce((total, tool) => total + estimateTextTokens(JSON.stringify(tool)), 0);
		return { tokens: estimatedTokens, source: "mixed", usageTokens: 0, estimatedTokens };
	}

	/** 完整助手消息提交后传入对应请求快照及响应；拒绝摘要、失败和不完整用量。 */
	observe(input: TokenEstimatorInput, response: ModelResponse): void {
		const { message, finishReason, usage, usageIncomplete } = response;
		const { inputTokens, outputTokens, totalTokens } = usage;
		if (
			input.purpose === "summary" ||
			usageIncomplete ||
			inputTokens === null ||
			outputTokens === null ||
			!Number.isSafeInteger(inputTokens) ||
			!Number.isSafeInteger(outputTokens) ||
			!Number.isSafeInteger(totalTokens) ||
			inputTokens <= 0 ||
			outputTokens < 0 ||
			totalTokens !== inputTokens + outputTokens ||
			!message.messageId ||
			input.messages.some((prior) => prior.messageId === message.messageId)
		) {
			return;
		}
		const calls = message.toolCalls;
		const complete =
			(finishReason === "stop" && calls.length === 0) ||
			(finishReason === "tool_calls" &&
				calls.length > 0 &&
				calls.every((call) => call.toolCallId && call.toolName) &&
				new Set(calls.map((call) => call.toolCallId)).size === calls.length);
		if (!complete) return;
		const messages = [...input.messages, message];
		this.baseline = {
			messageCount: messages.length,
			throughMessageId: message.messageId,
			fingerprint: fingerprint(input, messages),
			tokens: inputTokens + outputTokens,
		};
	}

	/** 成功提交压缩结果或切换上下文时显式调用；失败摘要不应清空旧基准。 */
	invalidate(): void {
		this.baseline = null;
	}
}

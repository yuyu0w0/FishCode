import { randomUUID } from "node:crypto";
import OpenAI, { APIConnectionTimeoutError, APIError } from "openai";
import { MAX_TIMEOUT_MS, MODEL_DEFAULTS } from "../config/defaults.ts";
import type { AppError } from "../shared/errors.ts";
import type { ModelFinishReason, ToolCall } from "../shared/messages.ts";
import {
	buildDeepSeekRequest,
	configError,
	parseDeepSeekChunk,
	parseDeepSeekUsage,
	protocolError,
} from "./deepseek-adapter.ts";
import {
	type DeepSeekClientOptions,
	type GenerateOptions,
	type ModelClient,
	type ModelEvent,
	type ModelRequest,
	ModelRequestError,
	type ModelResponse,
} from "./types.ts";

type TimeoutKind = "first_chunk" | "stream_idle";
type AbortReason = "cancelled" | TimeoutKind;

/** 限制超时配置范围，避免 Node.js 定时器溢出后变成极短等待。 */
function timeoutOption(field: string, value: number): number {
	if (!Number.isSafeInteger(value) || value <= 0 || value > MAX_TIMEOUT_MS)
		configError(field, `${field} must be an integer from 1 to ${MAX_TIMEOUT_MS}`);
	return value;
}

/** 用户取消不可重试；两种超时标记为可重试，仅供上层决策，客户端不会自动重发。 */
function abortFailure(reason: AbortReason): AppError {
	if (reason === "cancelled")
		return { code: "cancelled", message: "DeepSeek request cancelled", retryable: false, details: null };
	return {
		code: "timeout",
		message:
			reason === "first_chunk"
				? "DeepSeek sent no streamed chunk before the first-chunk timeout"
				: "DeepSeek stream was idle longer than the stream-idle timeout",
		retryable: true,
		details: { timeoutKind: reason },
	};
}

/** 将异常结束原因或缺失结束原因转换为统一错误；正常结束由调用处处理。 */
function finishFailure(finishReason: Exclude<ModelFinishReason, "stop" | "tool_calls"> | null): AppError {
	const details = { finishReason };
	switch (finishReason) {
		case "length":
			return {
				code: "output_truncated",
				message: "DeepSeek response hit the output token limit",
				retryable: false,
				details,
			};
		case "content_filter":
			return {
				code: "content_filtered",
				message: "DeepSeek response was stopped by the content filter",
				retryable: false,
				details,
			};
		case "insufficient_system_resource":
			return {
				code: "provider_overloaded",
				message: "DeepSeek lacked system resources to finish the response",
				retryable: true,
				details,
			};
		case "aborted":
			return { code: "transport_error", message: "DeepSeek aborted the response", retryable: true, details };
		case null:
			return {
				code: "transport_error",
				message: "DeepSeek stream ended without a finish reason",
				retryable: true,
				details,
			};
	}
}

/** 按 HTTP 状态区分配置、协议和传输错误；null 表示连接或流处理失败。 */
function httpFailure(status: number | null): AppError {
	const details = { httpStatus: status };
	if (status === null)
		return { code: "transport_error", message: "DeepSeek transport failed", retryable: true, details };
	const message = `DeepSeek HTTP request failed (${status})`;
	if (status === 400 || status === 422) return { code: "protocol_error", message, retryable: false, details };
	if (status === 401 || status === 402) return { code: "config_error", message, retryable: false, details };
	if (status === 503) return { code: "provider_overloaded", message, retryable: true, details };
	return { code: "transport_error", message, retryable: status === 429 || status >= 500, details };
}

/** 发起单次流式请求并累积结果；只返回工具调用声明，不执行工具。 */
export class DeepSeekClient implements ModelClient {
	private readonly client: OpenAI;
	private readonly firstChunkTimeoutMs: number;
	private readonly streamIdleTimeoutMs: number;

	constructor(options: DeepSeekClientOptions) {
		if (!options.apiKey?.trim()) configError("apiKey", "A nonempty API key is required");
		this.firstChunkTimeoutMs = timeoutOption(
			"firstChunkTimeoutMs",
			options.firstChunkTimeoutMs ?? MODEL_DEFAULTS.firstChunkTimeoutMs,
		);
		this.streamIdleTimeoutMs = timeoutOption(
			"streamIdleTimeoutMs",
			options.streamIdleTimeoutMs ?? MODEL_DEFAULTS.streamIdleTimeoutMs,
		);
		this.client = new OpenAI({
			apiKey: options.apiKey,
			baseURL: options.baseURL ?? MODEL_DEFAULTS.baseURL,
			// 关闭 SDK 自动重试，保证一次 generate 最多发起一次请求。
			maxRetries: 0,
			logLevel: "off",
			...(options.fetch ? { fetch: options.fetch } : {}),
		});
	}

	/** 成功时返回完整回复；失败时抛出统一错误，并附带仅供诊断的部分结果。 */
	async generate(request: ModelRequest, options: GenerateOptions = {}): Promise<ModelResponse> {
		// 每次调用独立保存标识、累积状态和取消控制器，避免并发请求相互影响。
		const controller = new AbortController();
		const attemptId = randomUUID();
		const messageId = randomUUID();
		const createdAt = new Date().toISOString();
		let content: string | null = null;
		let reasoningContent: string | null = null;
		let finishReason: ModelFinishReason | null = null;
		let usage = parseDeepSeekUsage(null);
		let toolCalls: ToolCall[] = [];
		const pending = new Map<number, ToolCall>();
		let timer: ReturnType<typeof setTimeout> | undefined;
		let abortReason: AbortReason | null = null;
		let ended = false;
		let failureReported = false;
		const reportFailure = (error: AppError) => {
			if (failureReported) return;
			failureReported = true;
			const { code, message, retryable, details } = error;
			try {
				options.onFailure?.({ code, message, retryable, details: structuredClone(details) });
			} catch {
				// 失败通知不能影响错误分类或资源清理。
			}
		};
		const stop = (reason: AbortReason) => {
			// 保留最先发生的取消或超时原因，防止后续信号覆盖错误分类。
			if (abortReason === null && !controller.signal.aborted) {
				abortReason = reason;
				reportFailure(abortFailure(reason));
				controller.abort();
			}
		};
		// 首包等待与流空闲共用一个定时器；处理分片和等待事件回调时暂停计时。
		const armTimer = (kind: TimeoutKind) => {
			clearTimeout(timer);
			timer = setTimeout(
				() => stop(kind),
				kind === "first_chunk" ? this.firstChunkTimeoutMs : this.streamIdleTimeoutMs,
			);
		};
		const pauseTimer = () => {
			clearTimeout(timer);
			timer = undefined;
		};
		const onAbort = () => stop("cancelled");
		const cleanup = () => {
			pauseTimer();
			options.signal?.removeEventListener("abort", onAbort);
		};
		const checkAbort = () => {
			if (abortReason !== null) throw new ModelRequestError(abortFailure(abortReason));
		};
		// 缺失的用量保留为 null，并通过 usageIncomplete 明确标记，不自行推算。
		const snapshot = (): ModelResponse => ({
			message: { messageId, role: "assistant", content, reasoningContent, toolCalls: [...toolCalls], createdAt },
			finishReason,
			usage: { ...usage },
			usageIncomplete: Object.values(usage).some((value) => value === null),
		});
		// 等待异步回调以维持事件顺序；取消信号可中断等待，回调异常转换为内部错误。
		const emit = async (event: ModelEvent) => {
			let onObserverAbort: (() => void) | undefined;
			try {
				const observed = Promise.resolve(options.onEvent?.(event));
				if (controller.signal.aborted) {
					// 已终止时仍调用回调发送收尾通知，但不再等待回调完成。
					void observed.catch(() => {});
					checkAbort();
					return;
				}
				const interrupted = new Promise<never>((_resolve, reject) => {
					onObserverAbort = () => reject(new Error("Observer wait interrupted"));
					controller.signal.addEventListener("abort", onObserverAbort, { once: true });
				});
				await Promise.race([observed, interrupted]);
				checkAbort();
			} catch {
				checkAbort();
				throw new ModelRequestError({
					code: "internal_error",
					message: "Model event observer failed",
					retryable: false,
					details: null,
				});
			} finally {
				if (onObserverAbort) controller.signal.removeEventListener("abort", onObserverAbort);
			}
		};
		const end = async () => {
			// 先记录已发送状态，即使回调失败也不重复发送 model_end。
			ended = true;
			await emit({
				type: "model_end",
				payload: {
					requestId: request.requestId,
					attemptId,
					purpose: request.purpose ?? "agent",
					finishReason,
					usage: { ...usage },
				},
			});
		};
		try {
			if (options.signal?.aborted) stop("cancelled");
			checkAbort();
			const body = buildDeepSeekRequest(request);
			options.signal?.addEventListener("abort", onAbort, { once: true });
			if (options.signal?.aborted) stop("cancelled");
			checkAbort();
			armTimer("first_chunk");
			// SDK 超时只覆盖等待响应头；自有首包定时器会继续覆盖到收到首个流式分片。
			const stream = await this.client.chat.completions.create(body, {
				signal: controller.signal,
				timeout: this.firstChunkTimeoutMs,
				maxRetries: 0,
			});
			for await (const raw of stream) {
				pauseTimer();
				checkAbort();
				// 即使同一分片的回复结构无效，也先保留已报告用量；缺失字段不覆盖此前值。
				const reported = parseDeepSeekUsage(
					typeof raw === "object" && raw !== null && "usage" in raw ? raw.usage : null,
				);
				usage = {
					inputTokens: reported.inputTokens ?? usage.inputTokens,
					outputTokens: reported.outputTokens ?? usage.outputTokens,
					totalTokens: reported.totalTokens ?? usage.totalTokens,
					cacheHitTokens: reported.cacheHitTokens ?? usage.cacheHitTokens,
					cacheMissTokens: reported.cacheMissTokens ?? usage.cacheMissTokens,
				};
				const chunk = parseDeepSeekChunk(raw);
				if (finishReason !== null && (chunk.content || chunk.reasoningContent || chunk.toolCalls.length))
					protocolError("Content arrived after the terminal chunk");
				// 思考与正文分别累积，并发布对应增量，供前端逐步显示。
				if (chunk.reasoningContent) {
					reasoningContent = (reasoningContent ?? "") + chunk.reasoningContent;
					await emit({
						type: "model_delta",
						payload: {
							requestId: request.requestId,
							attemptId,
							purpose: request.purpose ?? "agent",
							channel: "reasoningContent",
							text: chunk.reasoningContent,
						},
					});
					checkAbort();
				}
				if (chunk.content) {
					content = (content ?? "") + chunk.content;
					await emit({
						type: "model_delta",
						payload: {
							requestId: request.requestId,
							attemptId,
							purpose: request.purpose ?? "agent",
							channel: "content",
							text: chunk.content,
						},
					});
					checkAbort();
				}
				// 工具调用可交错分片：按 index 合并，参数保留为原始 JSON 字符串。
				for (const delta of chunk.toolCalls) {
					const call = pending.get(delta.index) ?? { toolCallId: "", toolName: "", argumentsJson: "" };
					if (delta.id !== undefined && call.toolCallId && call.toolCallId !== delta.id)
						protocolError("Conflicting tool call ID");
					if (delta.name !== undefined && call.toolName && call.toolName !== delta.name)
						protocolError("Conflicting tool call name");
					pending.set(delta.index, {
						toolCallId: delta.id ?? call.toolCallId,
						toolName: delta.name ?? call.toolName,
						argumentsJson: call.argumentsJson + (delta.argumentsJson ?? ""),
					});
				}
				if (chunk.finishReason !== null) {
					if (finishReason !== null && finishReason !== chunk.finishReason) protocolError("Conflicting finish reasons");
					finishReason = chunk.finishReason;
				}
				armTimer("stream_idle");
			}
			pauseTimer();
			checkAbort();
			if (finishReason !== "stop" && finishReason !== "tool_calls")
				throw new ModelRequestError(finishFailure(finishReason));
			if (finishReason === "stop" && pending.size) protocolError("Tool calls require a tool_calls finish reason");
			if (finishReason === "tool_calls") {
				if (!pending.size) protocolError("Missing completed tool calls");
				const seen = new Set<string>();
				const completed: ToolCall[] = [];
				// 仅在正常结束后校验索引连续、标识唯一和字段完整；参数原样交给工具流水线校验。
				for (const [position, [index, call]] of [...pending.entries()].sort(([a], [b]) => a - b).entries()) {
					if (index !== position || !call.toolCallId || !call.toolName || seen.has(call.toolCallId))
						protocolError("Incomplete or duplicate tool call");
					seen.add(call.toolCallId);
					completed.push(call);
				}
				toolCalls = completed;
			}
			await end();
			checkAbort();
			return snapshot();
		} catch (error) {
			cleanup();
			// 失败时保留部分文本和用量用于诊断，但清空工具调用，避免执行不完整结果。
			toolCalls = [];
			let failure: AppError;
			if (abortReason !== null) failure = abortFailure(abortReason);
			else if (error instanceof ModelRequestError) failure = error;
			else if (error instanceof APIConnectionTimeoutError) failure = abortFailure("first_chunk");
			else failure = httpFailure(error instanceof APIError ? (error.status ?? null) : null);
			reportFailure(failure);
			controller.abort();
			if (!ended) {
				try {
					await end();
				} catch {
					/* 收尾回调再次失败时，仍保留最初的请求错误。 */
				}
			}
			throw new ModelRequestError(failure, snapshot());
		} finally {
			cleanup();
		}
	}
}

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

function timeoutOption(field: string, value: number): number {
	if (!Number.isSafeInteger(value) || value <= 0 || value > MAX_TIMEOUT_MS)
		configError(field, `${field} must be an integer from 1 to ${MAX_TIMEOUT_MS}`);
	return value;
}

/** Plan section 5.3: user cancellation is final; either timeout may succeed if the same request is sent again. */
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

/** Plan section 5.3: abnormal finish reasons, plus a stream that closed without one. */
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

/** Plan section 5.3: HTTP status mapping; a null status means the connection or stream failed. */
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
			maxRetries: 0,
			logLevel: "off",
			...(options.fetch ? { fetch: options.fetch } : {}),
		});
	}

	async generate(request: ModelRequest, options: GenerateOptions = {}): Promise<ModelResponse> {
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
		const stop = (reason: AbortReason) => {
			if (!controller.signal.aborted) {
				abortReason = reason;
				controller.abort();
			}
		};
		// Only one transport timer runs at a time; it is paused while a chunk and its observers are processed.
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
		const snapshot = (): ModelResponse => ({
			message: { messageId, role: "assistant", content, reasoningContent, toolCalls: [...toolCalls], createdAt },
			finishReason,
			usage: { ...usage },
			usageIncomplete: Object.values(usage).some((value) => value === null),
		});
		const emit = async (event: ModelEvent) => {
			let onObserverAbort: (() => void) | undefined;
			try {
				const observed = Promise.resolve(options.onEvent?.(event));
				if (controller.signal.aborted) {
					// Deliver terminal failure notifications, but never wait indefinitely for observers.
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
			// The SDK timeout only bounds the wait for response headers; our first-chunk timer covers the same span and beyond.
			const stream = await this.client.chat.completions.create(body, {
				signal: controller.signal,
				timeout: this.firstChunkTimeoutMs,
				maxRetries: 0,
			});
			for await (const raw of stream) {
				pauseTimer();
				checkAbort();
				// Usage can be billed even when the accompanying choice is malformed.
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
				if (chunk.reasoningContent) {
					reasoningContent = (reasoningContent ?? "") + chunk.reasoningContent;
					await emit({
						type: "model_delta",
						payload: {
							requestId: request.requestId,
							attemptId,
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
						payload: { requestId: request.requestId, attemptId, channel: "content", text: chunk.content },
					});
					checkAbort();
				}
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
				// Only structure is checked here; argumentsJson is passed through verbatim for the tool pipeline.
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
			controller.abort();
			cleanup();
			toolCalls = [];
			let failure: AppError;
			if (abortReason !== null) failure = abortFailure(abortReason);
			else if (error instanceof ModelRequestError) failure = error;
			else if (error instanceof APIConnectionTimeoutError) failure = abortFailure("first_chunk");
			else failure = httpFailure(error instanceof APIError ? (error.status ?? null) : null);
			if (!ended) {
				try {
					await end();
				} catch {
					/* Preserve the original failure if an observer also fails. */
				}
			}
			throw new ModelRequestError(failure, snapshot());
		} finally {
			cleanup();
		}
	}
}

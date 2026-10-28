import { randomUUID } from "node:crypto";
import OpenAI, { APIConnectionTimeoutError, APIError } from "openai";
import { MODEL_DEFAULTS } from "../config/defaults.ts";
import type { AppError } from "../shared/errors.ts";
import type { ModelFinishReason, ToolCall } from "../shared/messages.ts";
import { buildDeepSeekRequest, parseDeepSeekChunk, parseDeepSeekUsage, protocolError } from "./deepseek-adapter.ts";
import {
	type DeepSeekClientOptions,
	type GenerateOptions,
	type ModelClient,
	type ModelEvent,
	type ModelRequest,
	ModelRequestError,
	type ModelResponse,
} from "./types.ts";

export class DeepSeekClient implements ModelClient {
	private readonly client: OpenAI;
	private readonly timeoutMs: number;

	constructor(options: DeepSeekClientOptions) {
		this.timeoutMs = options.requestTimeoutMs ?? MODEL_DEFAULTS.requestTimeoutMs;
		if (
			!options.apiKey?.trim() ||
			!Number.isSafeInteger(this.timeoutMs) ||
			this.timeoutMs <= 0 ||
			this.timeoutMs > 2147483647
		) {
			throw new ModelRequestError({
				code: "config_error",
				message: "A nonempty API key and valid request timeout are required",
				retryable: false,
				details: null,
			});
		}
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
		let abortCode: "cancelled" | "timeout" | null = null;
		let ended = false;
		const stop = (code: "cancelled" | "timeout") => {
			if (!controller.signal.aborted) {
				abortCode = code;
				controller.abort();
			}
		};
		const onAbort = () => stop("cancelled");
		const cleanup = () => {
			clearTimeout(timer);
			options.signal?.removeEventListener("abort", onAbort);
		};
		const checkAbort = () => {
			if (abortCode !== null)
				throw new ModelRequestError({
					code: abortCode,
					message: abortCode === "timeout" ? "DeepSeek request timed out" : "DeepSeek request cancelled",
					retryable: false,
					details: null,
				});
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
			timer = setTimeout(() => stop("timeout"), this.timeoutMs);
			const stream = await this.client.chat.completions.create(body, {
				signal: controller.signal,
				timeout: this.timeoutMs,
				maxRetries: 0,
			});
			for await (const raw of stream) {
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
			}
			checkAbort();
			if (finishReason === null) protocolError("Stream ended without a finish reason");
			if (finishReason !== "stop" && finishReason !== "tool_calls") {
				throw new ModelRequestError({
					code: finishReason === "length" || finishReason === "content_filter" ? "protocol_error" : "transport_error",
					message: "DeepSeek response did not complete normally",
					retryable: false,
					details: { finishReason },
				});
			}
			if (finishReason === "stop" && pending.size) protocolError("Tool calls require a tool_calls finish reason");
			if (finishReason === "tool_calls") {
				if (!pending.size) protocolError("Missing completed tool calls");
				const seen = new Set<string>();
				const completed: ToolCall[] = [];
				for (const [position, [index, call]] of [...pending.entries()].sort(([a], [b]) => a - b).entries()) {
					if (
						index !== position ||
						!call.toolCallId ||
						!call.toolName ||
						!call.argumentsJson ||
						seen.has(call.toolCallId)
					)
						protocolError("Incomplete or duplicate tool call");
					let args: unknown;
					try {
						args = JSON.parse(call.argumentsJson);
					} catch {
						protocolError("Tool arguments are not complete JSON");
					}
					if (typeof args !== "object" || args === null || Array.isArray(args))
						protocolError("Tool arguments must be a JSON object");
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
			if (abortCode !== null)
				failure = {
					code: abortCode,
					message: abortCode === "timeout" ? "DeepSeek request timed out" : "DeepSeek request cancelled",
					retryable: false,
					details: null,
				};
			else if (error instanceof ModelRequestError) failure = error;
			else if (error instanceof APIConnectionTimeoutError)
				failure = { code: "timeout", message: "DeepSeek request timed out", retryable: false, details: null };
			else {
				const status = error instanceof APIError ? (error.status ?? null) : null;
				failure = {
					code: "transport_error",
					message: status === null ? "DeepSeek transport failed" : `DeepSeek HTTP request failed (${status})`,
					retryable: status === null || status === 429 || status >= 500,
					details: { httpStatus: status },
				};
			}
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

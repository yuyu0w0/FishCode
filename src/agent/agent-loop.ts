import { randomUUID } from "node:crypto";
import { RUN_DEFAULTS } from "../config/defaults.ts";
import { type ModelClient, ModelRequestError, type ModelResponse } from "../model/types.ts";
import type { ContextManager } from "../shared/context.ts";
import type { AppError, ErrorCode, StopReason } from "../shared/errors.ts";
import type { EventSink } from "../shared/events.ts";
import type { Message, ModelFinishReason, SystemMessage, TokenUsage } from "../shared/messages.ts";
import type { Clock, RunLimits, RunResult, RunState, SteerMessage, SteerReceipt } from "../shared/runs.ts";
import type { HistoryStore, SessionEntry } from "../shared/sessions.ts";
import type { ToolResult } from "../shared/tools.ts";
import { type executeBatch, notStartedResult } from "../tool-runtime/execute-batch.ts";
import type { ToolRegistry } from "../tool-runtime/registry.ts";
import { type EventObserverFailure, EventPublisher } from "./event-publisher.ts";
import { RunControl } from "./run-control.ts";
import { SteerInbox } from "./steer-inbox.ts";

export interface AgentLoopDependencies {
	readonly model: ModelClient;
	readonly registry: ToolRegistry;
	readonly executeBatch: typeof executeBatch;
	readonly context: ContextManager;
	readonly history: HistoryStore;
	readonly events: EventSink;
	readonly onEventObserverError?: (failure: EventObserverFailure) => void | Promise<void>;
	readonly clock: Clock;
	readonly limits?: RunLimits;
	readonly systemPrompt: string;
}

interface ActiveRun {
	readonly control: RunControl;
	readonly steerInbox: SteerInbox;
}

export interface AgentRunInput {
	readonly sessionId: string;
	readonly workspaceRoot: string;
	readonly prompt: string;
}

type EventBody<Entry extends { type: string; payload: unknown }> = Entry extends unknown
	? Pick<Entry, "type" | "payload">
	: never;

class RunFailure extends Error {
	readonly stopReason: StopReason;
	readonly error: AppError;

	constructor(stopReason: StopReason, error: AppError) {
		super(error.message);
		this.stopReason = stopReason;
		const { code, message, retryable, details } = error;
		this.error = { code, message, retryable, details };
	}

	get code(): ErrorCode {
		return this.error.code;
	}
}

function operationFailure(code: "context_error" | "persistence_error" | "internal_error", cause: unknown): RunFailure {
	const message = cause instanceof Error ? cause.message : String(cause);
	return new RunFailure(code, { code, message, retryable: false, details: null });
}

function modelFailure(error: AppError): RunFailure {
	switch (error.code) {
		case "cancelled":
		case "protocol_error":
		case "output_truncated":
		case "internal_error":
			return new RunFailure(error.code, error);
		default:
			return new RunFailure("model_error", error);
	}
}

const ABNORMAL_FINISH = {
	length: { code: "output_truncated", retryable: false },
	content_filter: { code: "content_filtered", retryable: false },
	insufficient_system_resource: { code: "provider_overloaded", retryable: true },
	aborted: { code: "transport_error", retryable: true },
} as const;

function validateResponse({ finishReason, message }: ModelResponse): void {
	if (finishReason !== "stop" && finishReason !== "tool_calls") {
		const error =
			finishReason === null ? { code: "transport_error" as const, retryable: true } : ABNORMAL_FINISH[finishReason];
		throw modelFailure({ ...error, message: "模型未正常完成响应", details: { finishReason } });
	}
	const calls = message.toolCalls;
	if (finishReason === "stop" && calls.length === 0) return;
	if (
		finishReason === "tool_calls" &&
		calls.length > 0 &&
		calls.every((call) => call.toolCallId && call.toolName) &&
		new Set(calls.map((call) => call.toolCallId)).size === calls.length
	) {
		return;
	}
	throw new RunFailure("protocol_error", {
		code: "protocol_error",
		message: "模型回复的停止原因与工具调用不构成完整响应",
		retryable: false,
		details: { finishReason },
	});
}

function batchFailure(error: AppError, sideEffectUnknown: boolean): RunFailure {
	if (sideEffectUnknown) return new RunFailure("tool_effect_unknown", error);
	switch (error.code) {
		case "cancelled":
		case "persistence_error":
		case "protocol_error":
			return new RunFailure(error.code, error);
		default:
			return new RunFailure("internal_error", error);
	}
}

// 写回工具结果时可能中途失败。后续 Run 必须先等会话恢复阶段补齐，再发送历史。
function assertCompleteToolMessages(messages: readonly Message[]): void {
	let pending: readonly string[] = [];
	let next = 0;
	for (const message of messages) {
		if (next < pending.length) {
			if (message.role !== "tool" || message.toolCallId !== pending[next]) break;
			next++;
			continue;
		}
		if (message.role === "assistant") {
			pending = message.toolCalls.map((call) => call.toolCallId);
			next = 0;
		} else if (message.role === "tool") {
			throw operationFailure("persistence_error", new Error("历史中有未关联的工具结果"));
		}
	}
	if (next < pending.length) {
		throw operationFailure("persistence_error", new Error("历史中有未配对的工具调用，需要先核查并恢复会话"));
	}
}

function addTokens(previous: number | null, current: number | null): number | null {
	if (previous === null || current === null) return previous ?? current;
	return previous + current;
}

export class AgentLoop {
	private readonly dependencies: AgentLoopDependencies;
	private readonly activeSessions = new Map<string, ActiveRun>();

	constructor(dependencies: AgentLoopDependencies) {
		this.dependencies = dependencies;
	}

	getRunState(sessionId: string): RunState | null {
		return this.activeSessions.get(sessionId)?.control.state ?? null;
	}

	cancel(sessionId: string, runId: string): boolean {
		const active = this.activeSessions.get(sessionId)?.control;
		return active?.runId === runId && active.cancel();
	}

	steer(sessionId: string, runId: string, content: string): SteerReceipt {
		const steerId = randomUUID();
		const active = this.activeSessions.get(sessionId);
		if (!active || active.control.runId !== runId) {
			return { steerId, runId: null, accepted: false, rejectReason: "no_active_run" };
		}
		const { status } = active.control.state;
		if (status !== "running") {
			return {
				steerId,
				runId,
				accepted: false,
				rejectReason: status === "stopping" ? "run_stopping" : "run_finishing",
			};
		}
		const steer = Object.freeze({ steerId, content, receivedAt: this.dependencies.clock.nowIso() });
		if (!active.steerInbox.enqueue(steer)) {
			return { steerId, runId, accepted: false, rejectReason: "run_finishing" };
		}
		return { steerId, runId, accepted: true, rejectReason: null };
	}

	async run(input: AgentRunInput): Promise<RunResult> {
		const { sessionId } = input;
		if (this.activeSessions.has(sessionId)) {
			throw new RunFailure("internal_error", {
				code: "config_error",
				message: "当前会话已有活动 Run",
				retryable: false,
				details: { sessionId },
			});
		}
		const { clock, limits = RUN_DEFAULTS } = this.dependencies;
		const control = new RunControl(sessionId, randomUUID(), limits, clock);
		const active = { control, steerInbox: new SteerInbox() };
		this.activeSessions.set(sessionId, active);
		try {
			return await this.runActive(input, active);
		} finally {
			control.finish();
			if (this.activeSessions.get(sessionId) === active) this.activeSessions.delete(sessionId);
		}
	}

	private async runActive(
		{ sessionId, workspaceRoot, prompt }: AgentRunInput,
		{ control, steerInbox }: ActiveRun,
	): Promise<RunResult> {
		const {
			model,
			registry,
			executeBatch: dispatch,
			context,
			history,
			events,
			onEventObserverError,
			clock,
			systemPrompt,
		} = this.dependencies;
		const { runId, startedAt, signal, limits } = control;
		const publisher = new EventPublisher({
			sessionId,
			runId,
			clock,
			sink: events,
			...(onEventObserverError ? { onObserverError: onEventObserverError } : {}),
		});
		const { publish } = publisher;
		const systemMessage: SystemMessage = {
			role: "system",
			messageId: "system",
			content: systemPrompt,
			createdAt: startedAt,
		};
		const toolResults: ToolResult[] = [];
		let pendingSteers: SteerMessage[] = [];
		const queuedWritesAttempted = new Set<string>();
		let finalMessageId: string | null = null;
		let modelFinishReason: ModelFinishReason | null = null;
		let modelAttemptCount = 0;
		let usage: TokenUsage = {
			inputTokens: null,
			outputTokens: null,
			totalTokens: null,
			cacheHitTokens: null,
			cacheMissTokens: null,
		};
		let usageIncomplete = false;

		function recordStop(cause: unknown): void {
			const failure = cause instanceof RunFailure ? cause : operationFailure("internal_error", cause);
			control.stop(failure.stopReason, failure.error);
		}

		function recordUsage(current: TokenUsage, incomplete: boolean): void {
			usage = {
				inputTokens: addTokens(usage.inputTokens, current.inputTokens),
				outputTokens: addTokens(usage.outputTokens, current.outputTokens),
				totalTokens: addTokens(usage.totalTokens, current.totalTokens),
				cacheHitTokens: addTokens(usage.cacheHitTokens, current.cacheHitTokens),
				cacheMissTokens: addTokens(usage.cacheMissTokens, current.cacheMissTokens),
			};
			usageIncomplete ||= incomplete;
		}

		async function append(entry: EventBody<SessionEntry>): Promise<void> {
			try {
				await history.append({
					...entry,
					schemaVersion: 1,
					entryId: randomUUID(),
					sessionId,
					runId,
					timestamp: clock.nowIso(),
				});
			} catch (cause) {
				throw operationFailure("persistence_error", cause);
			}
		}

		async function readSnapshot() {
			try {
				return await history.readSnapshot(sessionId);
			} catch (cause) {
				throw operationFailure("persistence_error", cause);
			}
		}

		async function recordQueuedSteer(steer: SteerMessage): Promise<void> {
			if (queuedWritesAttempted.has(steer.steerId)) return;
			// 写入失败时在 RunResult 保留该补充，避免收尾时重复追加接收记录。
			queuedWritesAttempted.add(steer.steerId);
			const payload = { steer };
			publish({ type: "steer_queued", payload });
			await append({ type: "steer_queued", payload });
		}

		try {
			await append({ type: "run_start", payload: { limits } });
			publish({ type: "run_start", payload: { limits } });
			const tools = registry.getModelTools();
			assertCompleteToolMessages((await readSnapshot()).messages);
			await append({
				type: "message_committed",
				payload: { message: { role: "user", messageId: randomUUID(), createdAt: startedAt, content: prompt } },
			});

			while (!control.checkNextTurn()) {
				pendingSteers = steerInbox.takePending();
				let steer = pendingSteers[0];
				while (steer && !control.checkpoint()) {
					await recordQueuedSteer(steer);
					if (control.checkpoint()) break;
					// 用户消息已提交时，即使应用标记写入失败，也能按稳定 ID 识别。
					const messageId = `steer:${steer.steerId}`;
					await append({
						type: "message_committed",
						payload: { message: { role: "user", messageId, createdAt: steer.receivedAt, content: steer.content } },
					});
					pendingSteers.shift();
					queuedWritesAttempted.delete(steer.steerId);
					const payload = { steerId: steer.steerId, messageId };
					await append({ type: "steer_applied", payload });
					publish({ type: "steer_applied", payload });
					steer = pendingSteers[0];
				}
				const snapshot = await readSnapshot();
				if (control.checkpoint()) break;
				let prepared: Awaited<ReturnType<ContextManager["prepare"]>>;
				try {
					prepared = await context.prepare({ ...snapshot, messages: [systemMessage, ...snapshot.messages] }, signal);
				} catch (cause) {
					if (signal.aborted && cause === signal.reason) break;
					throw operationFailure("context_error", cause);
				}
				if (control.checkpoint()) break;

				const turnIndex = control.state.turnCount + 1;
				publish({ type: "turn_start", payload: { turnIndex } });
				let finalCandidate: string | null = null;
				try {
					if (control.checkpoint()) break;
					modelFinishReason = null;
					control.recordTurn();
					modelAttemptCount++;
					let response: ModelResponse;
					try {
						response = await model.generate(
							{ requestId: randomUUID(), purpose: "agent", messages: prepared.messages, tools },
							{ signal, onEvent: publish, onFailure: (error) => recordStop(modelFailure(error)) },
						);
					} catch (cause) {
						const partial = cause instanceof ModelRequestError ? cause.partial : null;
						modelFinishReason = partial?.finishReason ?? null;
						if (partial) recordUsage(partial.usage, partial.usageIncomplete);
						else usageIncomplete = true;
						throw cause instanceof ModelRequestError ? modelFailure(cause) : cause;
					}
					modelFinishReason = response.finishReason;
					recordUsage(response.usage, response.usageIncomplete);
					if (signal.aborted) break;
					validateResponse(response);
					const stopAfterModel = control.checkpoint();
					if (stopAfterModel && modelFinishReason === "stop") break;

					const { message } = response;
					await append({ type: "message_committed", payload: { message } });
					if (modelFinishReason === "stop") {
						finalCandidate = message.messageId;
					} else {
						const stop = control.checkToolBatch(message.toolCalls.length);
						let outcomes: readonly ToolResult[];
						if (stop) {
							const error: AppError = stop.error ?? {
								code: "tool_error",
								message: `Run 已停止：${stop.stopReason}`,
								retryable: false,
								details: { stopReason: stop.stopReason },
							};
							outcomes = message.toolCalls.map((call) => notStartedResult(call, error, clock.nowIso()));
						} else {
							const batch = await dispatch(
								registry,
								message.toolCalls,
								{ sessionId, runId, workspaceRoot, signal },
								{
									onEvent: publish,
									onUpdate: publish,
									hooks: {
										onToolStart(call) {
											control.recordToolStart();
											publish({ type: "tool_start", payload: call });
										},
									},
									onStop: (error, unknown) => recordStop(batchFailure(error, unknown)),
								},
							);
							outcomes = batch.outcomes;
							if (batch.error && !control.stopping) {
								const unknown =
									!["cancelled", "persistence_error", "protocol_error"].includes(batch.error.code) &&
									outcomes.some((result) => result.sideEffectStatus === "unknown" || result.status === "unknown");
								recordStop(batchFailure(batch.error, unknown));
							}
							control.checkpoint();
						}
						toolResults.push(...outcomes);
						for (const result of outcomes) {
							if (stop) publish({ type: "tool_end", payload: { result } });
							await append({ type: "tool_end", payload: { result } });
							await append({
								type: "message_committed",
								payload: {
									message: {
										role: "tool",
										messageId: randomUUID(),
										toolCallId: result.toolCallId,
										content: result.content,
										createdAt: result.finishedAt,
									},
								},
							});
						}
					}
				} catch (cause) {
					recordStop(cause);
				} finally {
					publish({ type: "turn_end", payload: { turnIndex, finishReason: modelFinishReason } });
				}

				if (control.checkpoint()) break;
				if (finalCandidate !== null && !steerInbox.hasPending) {
					// 跳出循环后直接关闭接收，队列检查与关闭之间没有 await。
					finalMessageId = finalCandidate;
					break;
				}
			}
		} catch (cause) {
			recordStop(cause);
		}
		control.beginClosing();
		const unappliedSteers = [...pendingSteers, ...steerInbox.close()];
		for (const steer of unappliedSteers) {
			try {
				await recordQueuedSteer(steer);
			} catch (cause) {
				recordStop(cause);
			}
		}

		let result: RunResult = {
			sessionId,
			runId,
			stopReason: control.stopping?.stopReason ?? "model_stop",
			modelFinishReason,
			finalMessageId,
			usage,
			usageIncomplete: modelAttemptCount === 0 || usageIncomplete,
			modelAttemptCount,
			toolResults,
			unappliedSteers,
			error: control.resultError,
			startedAt,
			finishedAt: clock.nowIso(),
			durationMs: control.durationMs,
		};
		try {
			await append({ type: "run_end", payload: { result } });
		} catch (cause) {
			recordStop(cause);
			result = { ...result, stopReason: control.stopping?.stopReason ?? result.stopReason, error: control.resultError };
		}
		publisher.finish(result);
		return result;
	}
}

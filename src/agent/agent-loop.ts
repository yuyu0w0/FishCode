import { randomUUID } from "node:crypto";
import { MODEL_DEFAULTS, RUN_DEFAULTS } from "../config/defaults.ts";
import type { Compactor } from "../context/compactor.ts";
import { groupMessageBlocks } from "../context/message-blocks.ts";
import { estimateMessageTokens } from "../context/token-estimator.ts";
import { type ModelClient, type ModelRequest, ModelRequestError, type ModelResponse } from "../model/types.ts";
import {
	type ContextCheckpoint,
	type ContextManager,
	ContextPreparationError,
	type ContextRequest,
	type ContextResult,
	type HistorySnapshot,
} from "../shared/context.ts";
import type { AppError, ErrorCode, StopReason } from "../shared/errors.ts";
import type { EventSink } from "../shared/events.ts";
import type { ModelFinishReason, SystemMessage, TokenUsage } from "../shared/messages.ts";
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
	readonly modelOptions?: Omit<ContextRequest, "tools">;
	readonly registry: ToolRegistry;
	readonly executeBatch: typeof executeBatch;
	readonly context: ContextManager;
	readonly compactor: Pick<Compactor, "summarize">;
	readonly history: HistoryStore;
	readonly events: EventSink;
	readonly onEventObserverError?: (failure: EventObserverFailure) => void | Promise<void>;
	readonly waitForEvents?: boolean;
	readonly publishContextUpdates?: boolean;
	readonly maxToolConcurrency?: number;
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
	readonly modelOptions?: Omit<ContextRequest, "tools">;
	readonly continuation?: {
		readonly fromRunId: string;
		readonly steers: readonly SteerMessage[];
		readonly verify: (signal: AbortSignal, runId: string) => Promise<string>;
	};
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

function contextFailure(cause: unknown): RunFailure {
	if (cause instanceof RunFailure) return cause;
	if (cause instanceof ContextPreparationError || cause instanceof ModelRequestError) {
		return new RunFailure("context_error", cause);
	}
	return operationFailure("context_error", cause);
}

const EMPTY_USAGE: TokenUsage = {
	inputTokens: null,
	outputTokens: null,
	totalTokens: null,
	cacheHitTokens: null,
	cacheMissTokens: null,
};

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
		{ sessionId, workspaceRoot, prompt, modelOptions: runModelOptions, continuation }: AgentRunInput,
		{ control, steerInbox }: ActiveRun,
	): Promise<RunResult> {
		const {
			model,
			modelOptions,
			registry,
			executeBatch: dispatch,
			context,
			compactor,
			history,
			events,
			onEventObserverError,
			waitForEvents,
			publishContextUpdates,
			maxToolConcurrency,
			clock,
			systemPrompt,
		} = this.dependencies;
		const requestOptions = { ...modelOptions, ...runModelOptions };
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
		let compactedHistoryVersion: number | null = null;
		let usage = EMPTY_USAGE;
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

		function publishContextUpdate(tokenDelta: number) {
			const totals = modelAttemptCount ? { usage, usageIncomplete } : null;
			publish({ type: "context_update", payload: { tokenDelta, totals } });
		}

		async function append(
			body: EventBody<SessionEntry> | EventBody<SessionEntry>[],
			releasedTokens = 0,
		): Promise<void> {
			const records = Array.isArray(body) ? body : [body];
			try {
				const entries = records.map(
					(entry): SessionEntry => ({
						...entry,
						schemaVersion: 1,
						entryId: randomUUID(),
						sessionId,
						runId,
						timestamp: clock.nowIso(),
					}),
				);
				const [first] = entries;
				if (first && entries.length === 1) await history.append(first);
				else if (first) await history.appendBatch(entries);
			} catch (cause) {
				throw operationFailure("persistence_error", cause);
			}
			if (publishContextUpdates && records[0]?.type === "message_committed") {
				let tokenDelta = -releasedTokens;
				for (const entry of records) {
					if (entry.type === "message_committed") tokenDelta += estimateMessageTokens(entry.payload.message);
				}
				publishContextUpdate(tokenDelta);
			}
		}

		function saveToolResults(results: readonly ToolResult[]): Promise<void> {
			return append(
				results.map(({ toolCallId, content, finishedAt, ...execution }) => ({
					type: "message_committed",
					payload: {
						message: { role: "tool", messageId: randomUUID(), toolCallId, content, createdAt: finishedAt },
						execution,
					},
				})),
			);
		}

		async function readSnapshot() {
			try {
				return await history.readSnapshot(sessionId);
			} catch (cause) {
				throw operationFailure("persistence_error", cause);
			}
		}

		function checkCompactionLimit(): void {
			const stop = control.checkpoint();
			if (!stop) return;
			throw new RunFailure(
				stop.stopReason,
				stop.error ?? {
					code: "timeout",
					message: "Run 已达到时长上限，停止上下文压缩",
					retryable: false,
					details: { stopReason: stop.stopReason },
				},
			);
		}

		async function compactContext(
			snapshot: HistorySnapshot,
			request: ContextRequest,
			coveredThroughMessageId: string,
			estimatedInputTokensBefore: number,
		): Promise<boolean> {
			if (control.checkpoint()) return false;
			publish({
				type: "compaction_start",
				payload: { historyVersion: snapshot.historyVersion, estimatedInputTokens: estimatedInputTokensBefore },
			});
			let summaryUsage = EMPTY_USAGE;
			let estimatedInputTokensAfter: number | null = null;
			let checkpointId: string | null = null;
			let error: AppError | null = null;
			try {
				let attempted = false;
				let draft: Awaited<ReturnType<Compactor["summarize"]>>;
				try {
					draft = await compactor.summarize({
						snapshot,
						coveredThroughMessageId,
						model: request.model ?? MODEL_DEFAULTS.model,
						signal,
						beforeModelAttempt() {
							checkCompactionLimit();
							attempted = true;
							modelAttemptCount++;
						},
					});
				} catch (cause) {
					const partial = cause instanceof ModelRequestError ? cause.partial : null;
					if (partial) {
						summaryUsage = partial.usage;
						recordUsage(summaryUsage, partial.usageIncomplete);
					} else if (attempted) {
						usageIncomplete = true;
					}
					throw cause;
				}
				summaryUsage = draft.usage;
				recordUsage(summaryUsage, draft.usageIncomplete);
				checkCompactionLimit();
				const checkpoint: ContextCheckpoint = {
					checkpointId: randomUUID(),
					historyVersion: draft.historyVersion,
					coveredThroughMessageId: draft.coveredThroughMessageId,
					summary: draft.summary,
					createdAt: clock.nowIso(),
				};
				try {
					const preview = await context.preview({ ...snapshot, checkpoint }, request, signal);
					estimatedInputTokensAfter = preview.estimatedInputTokens;
				} catch (cause) {
					if (cause instanceof ContextPreparationError && typeof cause.details?.estimatedInputTokens === "number") {
						estimatedInputTokensAfter = cause.details.estimatedInputTokens;
					}
					throw cause;
				}
				checkCompactionLimit();
				try {
					await history.commitCheckpoint(sessionId, checkpoint);
				} catch (cause) {
					throw operationFailure("persistence_error", cause);
				}
				checkpointId = checkpoint.checkpointId;
				context.invalidate(sessionId);
				return true;
			} catch (cause) {
				const stop = control.checkpoint();
				const failure = contextFailure(cause);
				error = signal.aborted && cause === signal.reason ? (stop?.error ?? failure.error) : failure.error;
				if (!stop) throw failure;
				if (failure.stopReason === "persistence_error") recordStop(failure);
				return false;
			} finally {
				publish({
					type: "compaction_end",
					payload: { checkpointId, estimatedInputTokensBefore, estimatedInputTokensAfter, usage: summaryUsage, error },
				});
				if (publishContextUpdates) publishContextUpdate(0);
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

		let runStarted = false;
		try {
			try {
				const recovery = await history.recover?.(sessionId);
				const prior = await history.readSnapshot(sessionId);
				groupMessageBlocks(prior.messages);
				if (
					recovery &&
					(recovery.backupPath ||
						recovery.hints.length ||
						recovery.interruptedRunIds.length ||
						recovery.unappliedSteers.length)
				)
					publish({ type: "session_recovery", payload: recovery });
			} catch (cause) {
				throw operationFailure("persistence_error", cause);
			}
			await append({
				type: "run_start",
				payload: {
					limits,
					pathReferences: true,
					...(continuation ? { continuedFromRunId: continuation.fromRunId } : {}),
				},
			});
			runStarted = true;
			publish({ type: "run_start", payload: { limits } });
			const request: ContextRequest = { ...requestOptions, tools: registry.getModelTools() };
			// 上次接收的补充应先于本轮在终端实时接收的补充。
			pendingSteers = [...(continuation?.steers ?? [])];
			const verification = continuation && !signal.aborted ? await continuation.verify(signal, runId) : "";
			await append({
				type: "message_committed",
				payload: {
					message: {
						role: "user",
						messageId: randomUUID(),
						createdAt: startedAt,
						content: verification ? `${prompt}\n\n${verification}` : prompt,
					},
				},
			});

			while (!control.checkNextTurn()) {
				pendingSteers.push(...steerInbox.takePending());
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
				const saved = await readSnapshot();
				const snapshot = { ...saved, messages: [systemMessage, ...saved.messages] };
				if (control.checkpoint()) break;
				let prepared: ContextResult;
				try {
					prepared = await context.prepare(snapshot, request, signal);
				} catch (cause) {
					if (signal.aborted && cause === signal.reason) break;
					const overflow =
						cause instanceof ContextPreparationError && cause.code === "context_error" ? cause.details : null;
					const coveredThrough = overflow?.suggestedCoveredThroughMessageId;
					const estimatedBefore = overflow?.estimatedInputTokens;
					if (
						typeof coveredThrough !== "string" ||
						!coveredThrough ||
						typeof estimatedBefore !== "number" ||
						snapshot.historyVersion === compactedHistoryVersion
					) {
						throw contextFailure(cause);
					}
					if (!(await compactContext(snapshot, request, coveredThrough, estimatedBefore))) break;
					compactedHistoryVersion = snapshot.historyVersion;
					// 重新读已提交的快照，先应用摘要期间收到的 steer，再准备主请求。
					continue;
				}
				if (control.checkpoint()) break;

				const turnIndex = control.state.turnCount + 1;
				const requestId = randomUUID();
				publish({ type: "turn_start", payload: { turnIndex } });
				let finalCandidate: string | null = null;
				let committed: ModelResponse["message"] | undefined;
				try {
					if (control.checkpoint()) break;
					modelFinishReason = null;
					control.recordTurn();
					modelAttemptCount++;
					const mainRequest: ModelRequest = {
						...request,
						requestId,
						purpose: "agent",
						messages: prepared.messages,
					};
					let response: ModelResponse;
					try {
						response = await model.generate(mainRequest, {
							signal,
							onEvent: publish,
							onFailure: (error) => recordStop(modelFailure(error)),
						});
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

					const { message, usage: requestUsage } = response;
					const hasUsage = Object.values(requestUsage).some((tokens) => tokens !== null);
					await append(
						{ type: "message_committed", payload: { message, ...(hasUsage ? { requestUsage } : {}) } },
						modelFinishReason === "stop" ? prepared.coveredPendingTokens : 0,
					);
					committed = message;
					context.observe(sessionId, prepared.checkpoint?.checkpointId ?? null, mainRequest, response);
					if (modelFinishReason === "stop") {
						finalCandidate = message.messageId;
					} else {
						const stop = control.checkToolBatch(message.toolCalls.length);
						if (stop) {
							const error: AppError = stop.error ?? {
								code: "tool_error",
								message: `Run 已停止：${stop.stopReason}`,
								retryable: false,
								details: { stopReason: stop.stopReason },
							};
							const outcomes = message.toolCalls.map((call) => notStartedResult(call, error, clock.nowIso()));
							toolResults.push(...outcomes);
							for (const result of outcomes) publish({ type: "tool_end", payload: { result } });
							await saveToolResults(outcomes);
						} else {
							const batch = await dispatch(
								registry,
								message.toolCalls,
								{ sessionId, runId, workspaceRoot, signal },
								{
									onEvent: publish,
									onResults: saveToolResults,
									onUpdate: publish,
									hooks: {
										onToolStart(call) {
											control.recordToolStart();
											publish({ type: "tool_start", payload: call });
										},
									},
									onStop: (error, unknown) => recordStop(batchFailure(error, unknown)),
									...(maxToolConcurrency === undefined ? {} : { maxConcurrency: maxToolConcurrency }),
								},
							);
							toolResults.push(...batch.outcomes);
							if (batch.error && !control.stopping) {
								const unknown =
									!["cancelled", "persistence_error", "protocol_error"].includes(batch.error.code) &&
									batch.outcomes.some((result) => result.sideEffectStatus === "unknown" || result.status === "unknown");
								recordStop(batchFailure(batch.error, unknown));
							}
							control.checkpoint();
						}
					}
				} catch (cause) {
					recordStop(cause);
				} finally {
					publish({
						type: "turn_end",
						payload: {
							turnIndex,
							requestId,
							finishReason: modelFinishReason,
							...(committed?.content ? { content: committed.content } : {}),
							...(committed?.reasoningContent ? { reasoningContent: committed.reasoningContent } : {}),
						},
					});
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
			if (!runStarted) break;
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
		if (runStarted) {
			try {
				await append({ type: "run_end", payload: { result } });
			} catch (cause) {
				recordStop(cause);
				result = {
					...result,
					stopReason: control.stopping?.stopReason ?? result.stopReason,
					error: control.resultError,
				};
			}
			publisher.finish(result);
			if (waitForEvents) await publisher.drain();
		}
		return result;
	}
}

import { TOOLS_DEFAULTS } from "../config/defaults.ts";
import type { AppError } from "../shared/errors.ts";
import type { AgentEvent } from "../shared/events.ts";
import type { ToolCall } from "../shared/messages.ts";
import type { ExecutionMode, ToolExecutionContext, ToolResult } from "../shared/tools.ts";
import {
	executePreparedToolCall,
	prepareToolCall,
	type ToolCallHooks,
	ToolPipelineError,
	type ToolPreparation,
} from "./prepare-call.ts";
import type { ToolRegistry } from "./registry.ts";

/** 会话、运行和事件序号由上层事件发布器补充。 */
export type ToolBatchEvent = Pick<Extract<AgentEvent, { type: "tool_end" }>, "type" | "payload">;
export type ToolProgressEvent = Pick<Extract<AgentEvent, { type: "tool_update" }>, "type" | "payload">;

export interface ExecuteBatchOptions {
	readonly mode?: ExecutionMode;
	readonly maxConcurrency?: number;
	readonly hooks?: ToolCallHooks;
	readonly onEvent?: (event: ToolBatchEvent) => void | Promise<void>;
	/** 串行时逐项等待提交；并行时在整批结束后按调用顺序提交。 */
	readonly onResults?: (results: readonly ToolResult[]) => Promise<void>;
	readonly onUpdate?: (event: ToolProgressEvent) => void | Promise<void>;
	/** 在批次停止派发时同步通知调用方，已启动任务仍会继续清理。 */
	readonly onStop?: (error: AppError, sideEffectUnknown: boolean) => void;
}

export interface BatchExecutionResult {
	readonly outcomes: readonly ToolResult[];
	/** 首次使批次停止派发的错误；普通工具失败仅记录在对应 outcome 中。 */
	readonly error: AppError | null;
}

export function notStartedResult(
	call: Pick<ToolCall, "toolCallId" | "toolName">,
	error: AppError,
	finishedAt = new Date().toISOString(),
): ToolResult {
	return {
		toolCallId: call.toolCallId,
		toolName: call.toolName,
		status: "not_started",
		sideEffectStatus: "none",
		content: `工具未启动：${error.message}`,
		details: null,
		error,
		startedAt: null,
		finishedAt,
	};
}

function infrastructureError(cause: unknown, stage: string): AppError {
	const message =
		typeof cause === "object" && cause !== null && "message" in cause && typeof cause.message === "string"
			? cause.message
			: "未提供错误说明";
	const code =
		typeof cause === "object" && cause !== null && "code" in cause && cause.code === "persistence_error"
			? "persistence_error"
			: "internal_error";
	return { code, message: `批量工具 ${stage} 失败：${message}`, retryable: false, details: { stage } };
}

/**
 * 先准备整批调用，再按执行模式派发；任何停止路径都等待活动调用和事件回调结束。
 * 只有调用方取消会通过信号通知已启动的工具；副作用未知、钩子或观察者失败只停止派发新调用。
 */
export async function executeBatch(
	registry: ToolRegistry,
	calls: readonly ToolCall[],
	context: ToolExecutionContext,
	options: ExecuteBatchOptions = {},
): Promise<BatchExecutionResult> {
	const input = calls.map(({ toolCallId, toolName, argumentsJson }) => ({ toolCallId, toolName, argumentsJson }));
	const mode = options.mode === undefined ? "parallel" : options.mode;
	const maxConcurrency = options.maxConcurrency === undefined ? TOOLS_DEFAULTS.maxConcurrency : options.maxConcurrency;
	const hooks = { ...options.hooks };
	const onEvent = options.onEvent;
	const onResults = options.onResults;
	const onUpdate = options.onUpdate;
	const onStop = options.onStop;
	function notifyStop(error: AppError, sideEffectUnknown: boolean): void {
		try {
			onStop?.(structuredClone(error), sideEffectUnknown);
		} catch {
			// 停止通知失败时仍保留原错误，并等待已启动任务清理。
		}
	}
	async function rejectBatch(error: AppError): Promise<BatchExecutionResult> {
		notifyStop(error, false);
		const outcomes = input.map((call) => notStartedResult(call, error));
		await commitResults(outcomes);
		return { outcomes, error };
	}
	const state: { error: AppError | null } = { error: null };
	let commitFailed = false;
	async function commitResults(results: readonly ToolResult[]): Promise<void> {
		if (!onResults || commitFailed || results.length === 0) return;
		try {
			await onResults(structuredClone(results));
		} catch (cause) {
			commitFailed = true;
			const error = infrastructureError(cause, "onResults");
			if (state.error) notifyStop(error, false);
			else stop(error);
		}
	}
	if (mode !== "sequential" && mode !== "parallel") {
		return rejectBatch({
			code: "config_error",
			message: "批量工具执行模式必须为 sequential 或 parallel",
			retryable: false,
			details: { field: "mode" },
		});
	}
	if (!Number.isSafeInteger(maxConcurrency) || maxConcurrency < 1) {
		return rejectBatch({
			code: "config_error",
			message: "maxConcurrency 必须为正的安全整数",
			retryable: false,
			details: { field: "maxConcurrency" },
		});
	}
	const ids = new Set<string>();
	for (const call of input) {
		if (ids.has(call.toolCallId)) {
			return rejectBatch({
				code: "protocol_error",
				message: `批次中出现重复 toolCallId：${call.toolCallId}`,
				retryable: false,
				details: { toolCallId: call.toolCallId },
			});
		}
		ids.add(call.toolCallId);
	}
	if (input.length === 0) return { outcomes: [], error: null };

	const outcomes: ToolResult[] = new Array<ToolResult>(input.length);
	const parentSignal = context.signal;
	// 工具和钩子只接收调用方的取消信号：批次内部停止只停止派发，不中止已启动的调用，
	// 也不会让记录副作用的后置钩子拿到已中止的信号而自身失败。
	const executionContext: ToolExecutionContext = { ...context };
	function stop(error: AppError, sideEffectUnknown = false): void {
		if (state.error !== null) return;
		state.error = {
			code: error.code,
			message: error.message,
			retryable: error.retryable,
			details: structuredClone(error.details),
		};
		notifyStop(state.error, sideEffectUnknown);
	}
	function onAbort(): void {
		stop({ code: "cancelled", message: "批量工具调用已取消", retryable: false, details: null });
	}
	/** 只有副作用未知才让单个结果停止整批；工具上报的 cancelled、internal_error 等仍是该调用的普通失败。 */
	function stopForResult(result: ToolResult): void {
		if (result.status === "unknown" || result.sideEffectStatus === "unknown") {
			stop(result.error ?? { code: "tool_error", message: "工具副作用未知", retryable: false, details: null }, true);
		}
	}
	const executionHooks: ToolCallHooks = {
		...hooks,
		afterToolCall: async (result, toolContext) => {
			// 结果已经明确需要停止时，不能等异步记录结束后才阻止其他工作者派发。
			stopForResult(result);
			await hooks.afterToolCall?.(result, toolContext);
		},
	};
	let sequential = false;
	async function finish(index: number, result: ToolResult): Promise<void> {
		// 先保留实际结果，观察者异常或修改不能抹去执行事实。
		outcomes[index] = result;
		try {
			await onEvent?.({ type: "tool_end", payload: { result: structuredClone(result) } });
		} catch (cause) {
			stop(infrastructureError(cause, "onEvent"));
		}
		if (sequential) await commitResults([result]);
	}
	parentSignal.addEventListener("abort", onAbort, { once: true });
	if (parentSignal.aborted) onAbort();
	try {
		let preparations: readonly ToolPreparation[] = [];
		let concurrency = 1;
		try {
			sequential =
				mode === "sequential" || input.some((call) => registry.get(call.toolName)?.executionMode === "sequential");
			concurrency = sequential ? 1 : Math.min(maxConcurrency, input.length);
			preparations = input.map((call) => prepareToolCall(registry, call));
		} catch (cause) {
			stop(infrastructureError(cause, "prepare"));
		}
		if (!sequential) {
			for (const [index, prepared] of preparations.entries()) {
				if (!prepared.ok) await finish(index, prepared.result);
			}
		}
		let nextIndex = 0;
		async function worker(): Promise<void> {
			while (state.error === null && nextIndex < preparations.length) {
				// 下标分配没有 await，多个工作者不会领取同一调用。
				const index = nextIndex++;
				const prepared = preparations[index];
				if (!prepared) continue;
				if (!prepared.ok) {
					if (sequential) await finish(index, prepared.result);
					continue;
				}
				let result: ToolResult;
				try {
					const callContext: ToolExecutionContext = onUpdate
						? {
								...executionContext,
								onUpdate: (content) =>
									onUpdate({
										type: "tool_update",
										payload: { toolCallId: prepared.call.toolCallId, content },
									}),
							}
						: executionContext;
					result = await executePreparedToolCall(prepared, callContext, executionHooks);
				} catch (cause) {
					if (cause instanceof ToolPipelineError) {
						stop(cause);
						result = cause.result;
					} else {
						const error = infrastructureError(cause, "execute");
						stop(error, true);
						result = {
							...notStartedResult(prepared.call, error),
							status: "unknown",
							sideEffectStatus: "unknown",
							content: error.message,
						};
					}
				}
				stopForResult(result);
				await finish(index, result);
			}
		}
		await Promise.all(Array.from({ length: concurrency }, () => worker()));
		for (const [index, call] of input.entries()) {
			if (outcomes[index] !== undefined) continue;
			const error = state.error ?? infrastructureError(new Error("调用未获得终态"), "dispatch");
			const prepared = preparations[index];
			await finish(index, prepared && !prepared.ok ? prepared.result : notStartedResult(call, error));
		}
		if (!sequential) await commitResults(outcomes);
		return { outcomes, error: state.error };
	} finally {
		parentSignal.removeEventListener("abort", onAbort);
	}
}

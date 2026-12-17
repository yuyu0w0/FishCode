import type { AppError, JsonObject } from "../shared/errors.ts";
import type { ToolStart } from "../shared/events.ts";
import type { ToolCall } from "../shared/messages.ts";
import type { PreparedToolCall, ToolExecutionContext, ToolResult } from "../shared/tools.ts";
import { type RegisteredTool, type ToolRegistry, UnvalidatedArgumentsError } from "./registry.ts";

export interface ReadyToolCall {
	readonly ok: true;
	readonly call: PreparedToolCall;
	readonly tool: RegisteredTool;
}

export type ToolPreparation = ReadyToolCall | { readonly ok: false; readonly result: ToolResult };

export type BeforeToolCallDecision = { readonly allowed: true } | { readonly allowed: false; readonly reason: string };

export interface ToolCallHooks {
	readonly beforeToolCall?: (
		call: PreparedToolCall,
		context: ToolExecutionContext,
	) => BeforeToolCallDecision | Promise<BeforeToolCallDecision>;
	/** 最终参数校验通过后、同步进入工具实现前记录启动。 */
	readonly onToolStart?: (call: ToolStart) => void;
	readonly afterToolCall?: (result: ToolResult, context: ToolExecutionContext) => void | Promise<void>;
}

/** 基础设施失败单独抛出，同时携带真实结果，供调度器停止派发并记录已经发生的副作用。 */
export class ToolPipelineError extends Error implements AppError {
	readonly code: AppError["code"];
	readonly retryable = false;
	readonly details: AppError["details"];
	readonly result: ToolResult;

	constructor(error: AppError, result: ToolResult, cause: unknown) {
		super(error.message, { cause });
		this.name = "ToolPipelineError";
		this.code = error.code;
		this.details = error.details;
		this.result = result;
	}
}

function errorMessage(cause: unknown): string {
	if (typeof cause === "object" && cause !== null && "message" in cause && typeof cause.message === "string") {
		return cause.message;
	}
	return typeof cause === "string" ? cause : "未提供错误说明";
}

function callError(message: string, details: JsonObject | null, code: AppError["code"] = "tool_error"): AppError {
	return { code, message, retryable: false, details };
}

function hookError(stage: "beforeToolCall" | "afterToolCall", cause: unknown): AppError {
	const code =
		typeof cause === "object" && cause !== null && "code" in cause && cause.code === "persistence_error"
			? "persistence_error"
			: "internal_error";
	return callError(`${stage} 钩子异常：${errorMessage(cause)}`, { stage }, code);
}

function failureResult(
	call: Pick<ToolCall, "toolCallId" | "toolName">,
	error: AppError,
	options: Partial<Pick<ToolResult, "status" | "sideEffectStatus" | "startedAt">> = {},
): ToolResult {
	return {
		toolCallId: call.toolCallId,
		toolName: call.toolName,
		status: options.status ?? "error",
		sideEffectStatus: options.sideEffectStatus ?? "none",
		content: error.message,
		details: error.details,
		error,
		startedAt: options.startedAt ?? null,
		finishedAt: new Date().toISOString(),
	};
}

/** JSON 不会产生 undefined，用它区分语法错误和合法的 null 或标量。 */
function parseArguments(call: ToolCall): unknown {
	try {
		return JSON.parse(call.argumentsJson);
	} catch {
		return undefined;
	}
}

/** 准备阶段不调用钩子，也不启动工具。 */
export function prepareToolCall(registry: ToolRegistry, call: ToolCall): ToolPreparation {
	const tool = registry.get(call.toolName);
	if (!tool) {
		return {
			ok: false,
			result: failureResult(call, callError(`未注册工具：${call.toolName}`, { stage: "lookup" })),
		};
	}
	const arguments_ = parseArguments(call);
	if (arguments_ === undefined) {
		return {
			ok: false,
			result: failureResult(call, callError("工具参数必须是合法的 JSON 对象", { stage: "json" })),
		};
	}
	if (typeof arguments_ !== "object" || arguments_ === null || Array.isArray(arguments_)) {
		return {
			ok: false,
			result: failureResult(
				call,
				callError("工具参数必须是非 null 的 JSON 对象，不能使用数组或标量", { stage: "json" }),
			),
		};
	}
	const issues = tool.validate(arguments_);
	if (issues.length > 0) {
		const explanation = issues.map(({ instancePath, message }) => `${instancePath || "/"}: ${message}`).join("; ");
		return {
			ok: false,
			result: failureResult(
				call,
				callError(`工具参数不符合 Schema：${explanation}`, {
					stage: "validation",
					issues: issues.map(({ instancePath, keyword, message }) => ({ instancePath, keyword, message })),
				}),
			),
		};
	}
	return {
		ok: true,
		call: { toolCallId: call.toolCallId, toolName: tool.toolName, arguments: arguments_ },
		tool,
	};
}

/** 只投影展示需要的字段，不转发写入正文和编辑参数。 */
function startSummary({ toolName, toolCallId }: Pick<ToolCall, "toolName" | "toolCallId">, args: unknown): ToolStart {
	const identity = { toolCallId, toolName };
	if (!args || typeof args !== "object") return identity;
	if (toolName === "bash" && "command" in args && typeof args.command === "string") {
		return { ...identity, command: args.command };
	}
	if (!("path" in args) || typeof args.path !== "string") return identity;
	if (toolName !== "read") return { ...identity, path: args.path };
	return {
		...identity,
		path: args.path,
		...("offset" in args && typeof args.offset === "number" ? { offset: args.offset } : {}),
		...("limit" in args && typeof args.limit === "number" ? { limit: args.limit } : {}),
	};
}

/** 旧调用只提取可辨认的目标，不按当前工具定义重新准备或执行。 */
export function savedToolSummary(call: ToolCall): ToolStart | null {
	const args = parseArguments(call);
	return args === undefined ? null : startSummary(call, args);
}

/** 在调度器授予执行名额后调用；取消只通知工具，必须等待实际操作完成清理。 */
export async function executePreparedToolCall(
	prepared: ReadyToolCall,
	context: ToolExecutionContext,
	hooks: ToolCallHooks = {},
): Promise<ToolResult> {
	const call = structuredClone(prepared.call);
	const { tool } = prepared;
	if (!context.signal.aborted && hooks.beforeToolCall) {
		try {
			const decision = await hooks.beforeToolCall(structuredClone(call), context);
			if (!decision.allowed) {
				return failureResult(call, callError(`工具调用被拒绝：${decision.reason}`, { stage: "beforeToolCall" }));
			}
		} catch (cause) {
			const error = hookError("beforeToolCall", cause);
			throw new ToolPipelineError(error, failureResult(call, error), cause);
		}
	}
	if (context.signal.aborted) {
		return failureResult(call, callError("工具调用在启动前被取消", { stage: "beforeExecute" }, "cancelled"), {
			status: "not_started",
		});
	}
	const startedAt = new Date().toISOString();
	let result: ToolResult;
	try {
		const { onToolStart } = hooks;
		const output = await tool.execute(
			call.arguments,
			context,
			onToolStart ? () => onToolStart(startSummary(call, call.arguments)) : undefined,
		);
		// Error 子类的自定义字段不能由 structuredClone 保留，先投影为共享错误协议。
		const error = output.error;
		result = {
			status: output.status,
			sideEffectStatus: output.sideEffectStatus,
			content: output.content,
			details: structuredClone(output.details),
			error:
				error === null
					? null
					: {
							code: error.code,
							message: error.message,
							retryable: error.retryable,
							details: structuredClone(error.details),
						},
			toolCallId: call.toolCallId,
			toolName: call.toolName,
			startedAt,
			finishedAt: new Date().toISOString(),
		};
		// success 与 error 必须互相印证；矛盾的结果不能当作成功或普通失败采信。
		if ((result.status === "success") !== (result.error === null)) {
			result = failureResult(
				call,
				callError("工具返回的 status 与 error 不一致", {
					stage: "execute",
					reportedStatus: output.status,
					hasError: output.error !== null,
				}),
				{ status: "unknown", sideEffectStatus: "unknown", startedAt },
			);
		}
	} catch (cause) {
		if (cause instanceof UnvalidatedArgumentsError) {
			// 工具尚未启动，确定没有副作用。
			result = failureResult(call, callError(cause.message, { stage: "validation" }));
		} else if (tool.readOnly) {
			// 只读工具抛出异常不会产生副作用，按普通失败处理，Run 可以继续。
			result = failureResult(call, callError(`工具执行失败：${errorMessage(cause)}`, { stage: "execute" }), {
				startedAt,
			});
		} else {
			// 工具没有返回结果时不能推断没有副作用，也不能自动重试修改操作。
			result = failureResult(call, callError(`工具执行结果未知：${errorMessage(cause)}`, { stage: "execute" }), {
				status: "unknown",
				sideEffectStatus: "unknown",
				startedAt,
			});
		}
	}
	if (hooks.afterToolCall) {
		try {
			await hooks.afterToolCall(structuredClone(result), context);
		} catch (cause) {
			throw new ToolPipelineError(hookError("afterToolCall", cause), result, cause);
		}
	}
	return result;
}

/** 单次调用入口；批量执行器可分别复用准备和执行两个阶段。 */
export async function runToolCall(
	registry: ToolRegistry,
	call: ToolCall,
	context: ToolExecutionContext,
	hooks: ToolCallHooks = {},
): Promise<ToolResult> {
	const prepared = prepareToolCall(registry, call);
	return prepared.ok ? executePreparedToolCall(prepared, context, hooks) : prepared.result;
}

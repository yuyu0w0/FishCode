import type { Static, TSchema } from "typebox";
import type { AppError, JsonObject } from "./errors.ts";

export type ToolName = "read" | "bash" | "edit" | "write";
export type ExecutionMode = "sequential" | "parallel";
export type ToolStatus = "success" | "error" | "cancelled" | "not_started" | "unknown";
export type SideEffectStatus = "none" | "applied" | "unknown";

/** The pipeline adds call identity and timestamps after execution. */
export type ToolExecutionOutput = Omit<ToolResult, "toolCallId" | "toolName" | "startedAt" | "finishedAt">;

export interface ToolExecutionContext {
	readonly sessionId: string;
	readonly runId: string;
	readonly workspaceRoot: string;
	readonly signal: AbortSignal;
	/** 绑定当前调用的可选进度通知，不属于模型参数。 */
	readonly onUpdate?: (content: string) => void | Promise<void>;
}

export interface ToolResult {
	readonly toolCallId: string;
	readonly toolName: string;
	readonly status: ToolStatus;
	readonly sideEffectStatus: SideEffectStatus;
	/** Content safe to include in the model's tool message. */
	readonly content: string;
	/** Structured evidence, such as exit codes and full log locations. */
	readonly details: JsonObject | null;
	readonly error: AppError | null;
	readonly startedAt: string | null;
	readonly finishedAt: string;
}

export interface ToolDefinition<Parameters extends TSchema = TSchema> {
	readonly toolName: ToolName;
	readonly description: string;
	readonly parametersSchema: Parameters;
	readonly executionMode: ExecutionMode;
	/** 声明工具没有任何副作用；执行异常时据此记录 sideEffectStatus=none，而不是 unknown。 */
	readonly readOnly?: boolean;
	/** Runtime-only function; the pipeline wraps its output as a complete ToolResult. */
	readonly execute: (arguments_: Static<Parameters>, context: ToolExecutionContext) => Promise<ToolExecutionOutput>;
}

export interface PreparedToolCall<Arguments = unknown> {
	readonly toolCallId: string;
	readonly toolName: ToolName;
	readonly arguments: Arguments;
}

import type { ContextCheckpoint, HistorySnapshot } from "./context.ts";
import type { Message, TokenUsage } from "./messages.ts";
import type { RunLimits, RunResult, SteerMessage } from "./runs.ts";
import type { ToolResult } from "./tools.ts";

export interface SessionMetadata {
	readonly sessionId: string;
	readonly schemaVersion: 1;
	readonly workspaceRoot: string;
	readonly createdAt: string;
	readonly updatedAt: string;
}

interface SessionEntryPayloads {
	session_metadata: { readonly metadata: SessionMetadata };
	message_committed: {
		readonly message: Message;
		/** 助手消息对应的单次主请求用量。 */
		readonly requestUsage?: TokenUsage;
		/** 工具的执行证据随消息保存在同一行；模型只接收 message。 */
		readonly execution?: Omit<ToolResult, "toolCallId" | "content" | "finishedAt">;
	};
	run_start: {
		readonly limits: RunLimits;
		readonly continuedFromRunId?: string;
		/** 旧运行的文件参数以 @ 开头时仍表示字面文件名。 */
		readonly pathReferences?: true;
	};
	run_end: { readonly result: RunResult };
	steer_queued: { readonly steer: SteerMessage };
	steer_applied: { readonly steerId: string; readonly messageId: string };
	tool_intent: { readonly toolCallId: string; readonly toolName: string; readonly argumentsJson: string };
	tool_end: { readonly result: ToolResult };
	context_checkpoint: { readonly checkpoint: ContextCheckpoint };
}

/** Committed records only: token deltas and runtime functions are not stored. */
export type SessionEntry = {
	[Type in keyof SessionEntryPayloads]: {
		readonly schemaVersion: 1;
		readonly entryId: string;
		readonly sessionId: string;
		readonly runId: string | null;
		readonly timestamp: string;
		readonly type: Type;
		readonly payload: SessionEntryPayloads[Type];
	};
}[keyof SessionEntryPayloads];

export interface HistoryStore {
	/** 仅在打开中断会话或启动新 Run 前调用，实时读取不补写结果。 */
	recover?(sessionId: string): Promise<SessionRecovery>;
	readSnapshot(sessionId: string): Promise<HistorySnapshot>;
	/** Resolves only after the entry has been committed. Returns the new version. */
	append(entry: SessionEntry): Promise<number>;
	/** 同一会话的非空批次按传入顺序追加，共用一次磁盘刷新。 */
	appendBatch(entries: readonly SessionEntry[]): Promise<number>;
	/** Must reject a stale historyVersion before replacing the current checkpoint. */
	commitCheckpoint(sessionId: string, checkpoint: ContextCheckpoint): Promise<void>;
}

export interface SessionRecovery {
	readonly backupPath: string | null;
	readonly hints: readonly string[];
	readonly interruptedRunIds: readonly string[];
	readonly unappliedSteers: readonly (SteerMessage & { readonly runId: string })[];
}

export interface SessionStore {
	create(metadata: SessionMetadata): Promise<void>;
	readEntries(sessionId: string): Promise<readonly SessionEntry[]>;
	/** Resolves only after the entry has been committed at the required durability boundary. */
	append(entry: SessionEntry): Promise<void>;
}

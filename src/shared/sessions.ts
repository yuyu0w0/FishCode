import type { ContextCheckpoint, HistorySnapshot } from "./context.ts";
import type { Message } from "./messages.ts";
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
	message_committed: { readonly message: Message };
	run_start: { readonly limits: RunLimits };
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
	readSnapshot(sessionId: string): Promise<HistorySnapshot>;
	/** Resolves only after the entry has been committed. Returns the new version. */
	append(entry: SessionEntry): Promise<number>;
	/** Must reject a stale historyVersion before replacing the current checkpoint. */
	commitCheckpoint(sessionId: string, checkpoint: ContextCheckpoint): Promise<void>;
}

export interface SessionStore {
	create(metadata: SessionMetadata): Promise<void>;
	readEntries(sessionId: string): Promise<readonly SessionEntry[]>;
	/** Resolves only after the entry has been committed at the required durability boundary. */
	append(entry: SessionEntry): Promise<void>;
}

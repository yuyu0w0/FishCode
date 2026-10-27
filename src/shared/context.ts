import type { Message } from "./messages.ts";

export interface ContextCheckpoint {
	readonly checkpointId: string;
	readonly historyVersion: number;
	/** Inclusive end of the contiguous historical prefix covered by summary. */
	readonly coveredThroughMessageId: string;
	readonly summary: string;
	readonly createdAt: string;
}

export interface HistorySnapshot {
	readonly sessionId: string;
	readonly historyVersion: number;
	readonly messages: readonly Message[];
	readonly checkpoint: ContextCheckpoint | null;
}

export interface ContextResult {
	readonly historyVersion: number;
	readonly messages: readonly Message[];
	readonly checkpoint: ContextCheckpoint | null;
	readonly estimatedInputTokens: number;
	readonly inputBudgetTokens: number;
}

export interface ContextManager {
	prepare(snapshot: HistorySnapshot, signal: AbortSignal): Promise<ContextResult>;
}

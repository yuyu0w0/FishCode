import type { ContextCheckpoint, HistorySnapshot } from "../../src/shared/context.ts";
import type { HistoryStore, SessionEntry } from "../../src/shared/sessions.ts";

export class InMemoryHistory implements HistoryStore {
	private readonly entries = new Map<string, SessionEntry[]>();
	private readonly checkpoints = new Map<string, ContextCheckpoint>();

	readEntries(sessionId: string): readonly SessionEntry[] {
		return structuredClone(this.entries.get(sessionId) ?? []);
	}

	async readSnapshot(sessionId: string): Promise<HistorySnapshot> {
		const entries = this.readEntries(sessionId);
		return {
			sessionId,
			historyVersion: entries.length,
			checkpoint: structuredClone(this.checkpoints.get(sessionId) ?? null),
			messages: entries.flatMap((entry) => (entry.type === "message_committed" ? [entry.payload.message] : [])),
		};
	}

	async append(entry: SessionEntry): Promise<number> {
		const entries = this.entries.get(entry.sessionId) ?? [];
		entries.push(structuredClone(entry));
		this.entries.set(entry.sessionId, entries);
		return entries.length;
	}

	async commitCheckpoint(sessionId: string, checkpoint: ContextCheckpoint): Promise<void> {
		if (checkpoint.historyVersion !== (this.entries.get(sessionId)?.length ?? 0)) {
			throw new Error("历史版本已经变化");
		}
		this.checkpoints.set(sessionId, structuredClone(checkpoint));
	}
}

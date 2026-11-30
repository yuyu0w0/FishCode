import { randomUUID } from "node:crypto";
import type { ContextCheckpoint, HistorySnapshot } from "../shared/context.ts";
import type { HistoryStore, SessionEntry } from "../shared/sessions.ts";
import { JsonlStore } from "./jsonl-store.ts";
import { findContinuation } from "./recovery.ts";

export class SessionManager implements HistoryStore {
	private readonly store: JsonlStore;

	constructor(store = new JsonlStore()) {
		this.store = store;
	}

	recover(sessionId: string) {
		return this.store.recover(sessionId);
	}

	async findContinuation(sessionId: string) {
		const recovery = await this.recover(sessionId);
		return findContinuation(await this.store.readEntries(sessionId), recovery);
	}

	async readSnapshot(sessionId: string): Promise<HistorySnapshot> {
		const entries = await this.store.readEntries(sessionId);
		const latest = entries.findLast((entry) => entry.type === "context_checkpoint");
		return {
			sessionId,
			historyVersion: entries.length,
			checkpoint: latest?.payload.checkpoint ?? null,
			messages: entries.flatMap((entry) => (entry.type === "message_committed" ? [entry.payload.message] : [])),
		};
	}

	append(entry: SessionEntry): Promise<number> {
		return this.store.appendCommitted(entry);
	}

	appendBatch(entries: readonly SessionEntry[]): Promise<number> {
		return this.store.appendBatch(entries);
	}

	async commitCheckpoint(sessionId: string, checkpoint: ContextCheckpoint): Promise<void> {
		await this.store.append({
			schemaVersion: 1,
			sessionId,
			entryId: randomUUID(),
			runId: null,
			timestamp: checkpoint.createdAt,
			type: "context_checkpoint",
			payload: { checkpoint },
		});
	}
}

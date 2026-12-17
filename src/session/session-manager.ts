import { randomUUID } from "node:crypto";
import type { ContextCheckpoint, HistorySnapshot } from "../shared/context.ts";
import type { TokenUsage } from "../shared/messages.ts";
import type { HistoryStore, SessionEntry } from "../shared/sessions.ts";
import { JsonlStore } from "./jsonl-store.ts";
import { findContinuation } from "./recovery.ts";

function buildSnapshot(sessionId: string, entries: readonly SessionEntry[]): HistorySnapshot {
	const latest = entries.findLast((entry) => entry.type === "context_checkpoint");
	return {
		sessionId,
		historyVersion: entries.length,
		checkpoint: latest?.payload.checkpoint ?? null,
		messages: entries.flatMap((entry) => (entry.type === "message_committed" ? [entry.payload.message] : [])),
	};
}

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
		return buildSnapshot(sessionId, await this.store.readEntries(sessionId));
	}

	/** 只限制界面回显，预算和下次运行仍使用完整快照。 */
	async readSession(sessionId: string) {
		const entries = await this.store.readEntries(sessionId);
		return { snapshot: buildSnapshot(sessionId, entries), entries };
	}

	async readContextStatus(sessionId: string): Promise<{ usage: TokenUsage | null; snapshot: HistorySnapshot }> {
		const entries = await this.store.readEntries(sessionId);
		const snapshot = buildSnapshot(sessionId, entries);
		for (let index = entries.length - 1; index >= 0; index--) {
			const entry = entries[index];
			if (entry?.type !== "message_committed" || entry.payload.message.role !== "assistant") continue;
			const usage = entry.payload.requestUsage;
			if (usage && Object.values(usage).some((tokens) => tokens !== null)) return { usage, snapshot };
		}
		return { usage: null, snapshot };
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

import type { SteerMessage } from "../shared/runs.ts";

export class SteerInbox {
	private pending: SteerMessage[] = [];
	private closed = false;

	get hasPending(): boolean {
		return this.pending.length > 0;
	}

	enqueue(steer: SteerMessage): boolean {
		if (this.closed) return false;
		this.pending.push(steer);
		return true;
	}

	/** 将当前快照交给消费者，其后到达的输入写入新的队列。 */
	takePending(): SteerMessage[] {
		const snapshot = this.pending;
		this.pending = [];
		return snapshot;
	}

	close(): SteerMessage[] {
		this.closed = true;
		return this.takePending();
	}
}

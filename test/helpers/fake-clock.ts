import type { Clock } from "../../src/shared/runs.ts";

export class FakeClock implements Clock {
	private elapsedMs = 0;
	private readonly epochMs: number;

	constructor(startedAt = "2026-01-01T00:00:00.000Z") {
		this.epochMs = Date.parse(startedAt);
	}

	advance(ms: number): void {
		this.elapsedMs += ms;
	}

	nowMs(): number {
		return this.elapsedMs;
	}

	nowIso(): string {
		return new Date(this.epochMs + this.elapsedMs).toISOString();
	}

	async sleep(_delayMs: number, signal: AbortSignal): Promise<void> {
		signal.throwIfAborted();
		throw new Error("测试时钟只由 advance 推进");
	}
}

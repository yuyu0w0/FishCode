import type { AppError, StopReason } from "../shared/errors.ts";
import type { Clock, RunLimits, RunState, RunStatus } from "../shared/runs.ts";

type RunStop = { readonly stopReason: StopReason; readonly error: AppError | null };

export class RunControl {
	readonly runId: string;
	readonly startedAt: string;
	readonly limits: RunLimits;
	private readonly sessionId: string;
	private readonly clock: Clock;
	private readonly startMs: number;
	private readonly controller = new AbortController();
	private status: RunStatus = "running";
	private turnCount = 0;
	private toolCallCount = 0;
	private firstStop: RunStop | null = null;
	private readonly additionalErrors: AppError[] = [];

	constructor(sessionId: string, runId: string, limits: RunLimits, clock: Clock) {
		if (
			!Number.isSafeInteger(limits.maxTurns) ||
			limits.maxTurns < 1 ||
			!Number.isSafeInteger(limits.maxToolCalls) ||
			limits.maxToolCalls < 0 ||
			!Number.isSafeInteger(limits.maxDurationMs) ||
			limits.maxDurationMs < 1
		) {
			throw Object.assign(new RangeError("Run 限制必须是有效的整数，只有工具次数允许为零"), { code: "config_error" });
		}
		this.sessionId = sessionId;
		this.runId = runId;
		this.limits = Object.freeze({ ...limits });
		this.clock = clock;
		this.startMs = clock.nowMs();
		this.startedAt = clock.nowIso();
	}

	get signal(): AbortSignal {
		return this.controller.signal;
	}

	get state(): RunState {
		return {
			sessionId: this.sessionId,
			runId: this.runId,
			status: this.status,
			turnCount: this.turnCount,
			toolCallCount: this.toolCallCount,
			startedAt: this.startedAt,
		};
	}

	get durationMs(): number {
		return this.clock.nowMs() - this.startMs;
	}

	get stopping(): RunStop | null {
		return this.firstStop;
	}

	get resultError(): AppError | null {
		const [secondary] = this.additionalErrors;
		const primary = this.firstStop?.error ?? secondary ?? null;
		const additional = this.firstStop?.error ? this.additionalErrors : this.additionalErrors.slice(1);
		if (!primary || additional.length === 0) return primary;
		return { ...primary, details: { ...primary.details, additionalErrors: additional.map((error) => ({ ...error })) } };
	}

	checkpoint(): RunStop | null {
		if (!this.firstStop && this.status === "running" && this.durationMs >= this.limits.maxDurationMs) {
			this.stop("max_duration");
		}
		return this.firstStop;
	}

	checkNextTurn(): RunStop | null {
		const stop = this.checkpoint();
		if (stop) return stop;
		return this.turnCount >= this.limits.maxTurns ? this.stop("max_turns") : null;
	}

	recordTurn(): void {
		this.turnCount++;
	}

	checkToolBatch(size: number): RunStop | null {
		const stop = this.checkpoint();
		if (stop) return stop;
		return size > this.limits.maxToolCalls - this.toolCallCount ? this.stop("max_tool_calls") : null;
	}

	recordToolStart(): void {
		this.toolCallCount++;
	}

	stop(stopReason: StopReason, error: AppError | null = null): RunStop {
		if (this.firstStop) {
			if (error && error.code !== this.firstStop.error?.code) this.additionalErrors.push(error);
			return this.firstStop;
		}
		this.firstStop = { stopReason, error };
		if (this.status === "running") this.status = "stopping";
		return this.firstStop;
	}

	cancel(): boolean {
		if (this.status === "closing" || this.status === "finished" || this.signal.aborted) return false;
		if (!this.firstStop) {
			this.stop("cancelled", { code: "cancelled", message: "用户取消了当前 Run", retryable: false, details: null });
		}
		this.controller.abort();
		return true;
	}

	beginClosing(): void {
		this.status = "closing";
	}

	finish(): void {
		this.status = "finished";
	}
}

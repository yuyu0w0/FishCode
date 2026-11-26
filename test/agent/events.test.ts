import { afterEach, describe, expect, it, vi } from "vitest";
import { type EventObserverFailure, EventPublisher } from "../../src/agent/event-publisher.ts";
import type { AgentEvent, EventSink } from "../../src/shared/events.ts";
import type { RunResult } from "../../src/shared/runs.ts";
import { FakeClock } from "../helpers/fake-clock.ts";

const usage = { inputTokens: null, outputTokens: null, totalTokens: null, cacheHitTokens: null, cacheMissTokens: null };
const startedAt = "2026-01-01T00:00:00.000Z";
const result: RunResult = {
	sessionId: "session",
	runId: "run",
	stopReason: "model_stop",
	modelFinishReason: "stop",
	finalMessageId: "answer",
	usage,
	usageIncomplete: true,
	modelAttemptCount: 1,
	toolResults: [],
	unappliedSteers: [],
	error: null,
	startedAt,
	finishedAt: startedAt,
	durationMs: 0,
};

function createPublisher(sink: EventSink, clock = new FakeClock()) {
	const onObserverError = vi.fn();
	const publisher = new EventPublisher({
		sessionId: "session",
		runId: "run",
		clock,
		sink,
		onObserverError,
		observerTimeoutMs: 20,
	});
	return { publisher, onObserverError };
}

afterEach(() => vi.useRealTimers());

describe("EventPublisher", () => {
	it("按入队顺序投递交错的工具回调，并为每个事件分配 Run 内序号", async () => {
		const clock = new FakeClock();
		const delivered: AgentEvent[] = [];
		const { publisher } = createPublisher(
			{
				async publish(event) {
					delivered.push(event);
				},
			},
			clock,
		);
		publisher.publish({ type: "tool_start", payload: { toolCallId: "a", toolName: "read" } });
		clock.advance(1);
		await Promise.all([
			Promise.resolve().then(() => {
				publisher.publish({ type: "tool_update", payload: { toolCallId: "b", content: "B" } });
			}),
			Promise.resolve().then(() => {
				publisher.publish({ type: "tool_update", payload: { toolCallId: "a", content: "A" } });
			}),
		]);
		publisher.publish({ type: "compaction_start", payload: { historyVersion: 3, estimatedInputTokens: 100 } });
		publisher.finish(result);

		await vi.waitFor(() => expect(delivered.at(-1)?.type).toBe("run_end"));
		expect(delivered.map((event) => [event.seq, event.type, event.timestamp])).toEqual([
			[1, "tool_start", startedAt],
			[2, "tool_update", "2026-01-01T00:00:00.001Z"],
			[3, "tool_update", "2026-01-01T00:00:00.001Z"],
			[4, "compaction_start", "2026-01-01T00:00:00.001Z"],
			[5, "run_end", "2026-01-01T00:00:00.001Z"],
		]);
		expect(delivered.every((event) => event.runId === "run" && event.sessionId === "session")).toBe(true);
		expect(delivered.slice(1, 3)).toMatchObject([{ payload: { toolCallId: "b" } }, { payload: { toolCallId: "a" } }]);
	});

	it("记录观察者抛错和拒绝，之后的事件仍可投递", async () => {
		const thrown = new Error("同步异常");
		const rejected = new Error("异步异常");
		const delivered: AgentEvent[] = [];
		const failures: EventObserverFailure[] = [];
		const publisher = new EventPublisher({
			sessionId: "session",
			runId: "run",
			clock: new FakeClock(),
			sink: {
				publish(event) {
					if (event.type === "turn_start") throw thrown;
					if (event.type === "turn_end") return Promise.reject(rejected);
					delivered.push(event);
					return Promise.resolve();
				},
			},
			async onObserverError(failure) {
				failures.push(failure);
				throw new Error("诊断回调失败");
			},
		});
		publisher.publish({ type: "turn_start", payload: { turnIndex: 1 } });
		publisher.publish({ type: "turn_end", payload: { turnIndex: 1, finishReason: "stop" } });
		publisher.finish(result);

		await vi.waitFor(() => expect(delivered).toHaveLength(1));
		expect(delivered[0]).toMatchObject({ seq: 3, type: "run_end", payload: { result } });
		expect(failures.map(({ type, seq, cause }) => [type, seq, cause])).toEqual([
			["turn_start", 1, thrown],
			["turn_end", 2, rejected],
		]);
	});

	it("观察者一直等待时到期继续投递结束事件，结束后拒绝迟到更新", async () => {
		vi.useFakeTimers();
		const delivered: AgentEvent[] = [];
		const { publisher, onObserverError } = createPublisher({
			async publish(event) {
				delivered.push(event);
				if (event.type === "tool_update") await new Promise<void>(() => {});
			},
		});
		publisher.publish({ type: "tool_update", payload: { toolCallId: "a", content: "阻塞" } });
		publisher.finish(result);
		publisher.finish(result);
		publisher.publish({ type: "tool_update", payload: { toolCallId: "a", content: "迟到" } });

		await vi.advanceTimersByTimeAsync(19);
		expect(delivered.map(({ type }) => type)).toEqual(["tool_update"]);
		await vi.advanceTimersByTimeAsync(1);
		expect(delivered.map(({ type }) => type)).toEqual(["tool_update", "run_end"]);
		expect(onObserverError).toHaveBeenCalledTimes(1);
		expect(onObserverError).toHaveBeenCalledWith(
			expect.objectContaining({ runId: "run", seq: 1, type: "tool_update" }),
		);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("观察者修改事件负载时保留入队时的原始运行结果", async () => {
		const seen = vi.fn();
		const supplied = { ...result };
		const { publisher } = createPublisher({
			async publish(event) {
				if (event.type !== "run_end") return;
				seen(event.payload.result.stopReason);
				Object.assign(event.payload.result, { stopReason: "internal_error" });
			},
		});
		publisher.finish(supplied);
		supplied.stopReason = "cancelled";

		await vi.waitFor(() => expect(seen).toHaveBeenCalledWith("model_stop"));
		expect(supplied.stopReason).toBe("cancelled");
	});
});

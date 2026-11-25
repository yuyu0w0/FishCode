import { describe, expect, it } from "vitest";
import { RunControl } from "../../src/agent/run-control.ts";
import { FakeClock } from "../helpers/fake-clock.ts";

function createControl(clock = new FakeClock()) {
	return new RunControl("session", "run", { maxTurns: 1, maxToolCalls: 2, maxDurationMs: 100 }, clock);
}

describe("RunControl", () => {
	it("仅在检查点发现时长达到上限，并保留首次停止原因", () => {
		const clock = new FakeClock();
		const control = createControl(clock);
		clock.advance(99);
		expect(control.checkpoint()).toBeNull();
		clock.advance(1);
		expect(control.state.status).toBe("running");
		expect(control.signal.aborted).toBe(false);
		expect(control.checkpoint()).toMatchObject({ stopReason: "max_duration" });
		expect(control.signal.aborted).toBe(false);
		control.stop("internal_error", { code: "internal_error", message: "清理出错", retryable: false, details: null });
		expect(control.stopping).toMatchObject({ stopReason: "max_duration" });
	});

	it("最后一轮仍可执行工具，达到轮次上限时拒绝下一轮", () => {
		const control = createControl();
		expect(control.checkNextTurn()).toBeNull();
		control.recordTurn();
		expect(control.state.turnCount).toBe(1);
		expect(control.checkToolBatch(2)).toBeNull();
		expect(control.checkNextTurn()).toMatchObject({ stopReason: "max_turns" });
	});

	it("工具准入检查不消耗额度，实际启动后按剩余额度拒绝整批", () => {
		const control = createControl();
		expect(control.checkToolBatch(2)).toBeNull();
		expect(control.state.toolCallCount).toBe(0);
		control.recordToolStart();
		expect(control.checkToolBatch(2)).toMatchObject({ stopReason: "max_tool_calls" });
		expect(control.state.toolCallCount).toBe(1);
	});

	it("取消同步登记停止状态，重复取消仅触发一次信号", () => {
		const control = createControl();
		const states: string[] = [];
		control.signal.addEventListener("abort", () => states.push(control.state.status));
		expect(control.cancel()).toBe(true);
		expect(control.cancel()).toBe(false);
		expect(states).toEqual(["stopping"]);
		expect(control.stopping).toMatchObject({ stopReason: "cancelled" });
		control.beginClosing();
		expect(control.state.status).toBe("closing");
		expect(control.cancel()).toBe(false);
		control.finish();
		expect(control.state.status).toBe("finished");
	});
});

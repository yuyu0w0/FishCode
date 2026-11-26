import { describe, expect, it } from "vitest";
import { SteerInbox } from "../../src/agent/steer-inbox.ts";

const first = { steerId: "s1", content: "先运行测试", receivedAt: "2026-11-26T00:00:00.000Z" };
const second = { steerId: "s2", content: "只跑单测", receivedAt: first.receivedAt };

describe("SteerInbox", () => {
	it("按接收顺序取出快照，后到输入留给下一次消费", () => {
		const inbox = new SteerInbox();
		expect(inbox.enqueue(first)).toBe(true);
		expect(inbox.enqueue(second)).toBe(true);
		const snapshot = inbox.takePending();
		const late = { ...second, steerId: "s3" };
		expect(inbox.enqueue(late)).toBe(true);
		expect(snapshot).toEqual([first, second]);
		expect(inbox.takePending()).toEqual([late]);
		expect(inbox.takePending()).toEqual([]);
	});

	it("关闭时取出剩余输入，之后拒绝入队", () => {
		const inbox = new SteerInbox();
		inbox.enqueue(first);
		expect(inbox.hasPending).toBe(true);
		expect(inbox.close()).toEqual([first]);
		expect(inbox.hasPending).toBe(false);
		expect(inbox.enqueue(second)).toBe(false);
		expect(inbox.close()).toEqual([]);
	});
});

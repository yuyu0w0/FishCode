import { describe, expect, it } from "vitest";
import { findPendingUserMessages, groupMessageBlocks, selectRecentStart } from "../../src/context/message-blocks.ts";
import type { AssistantMessage, Message } from "../../src/shared/messages.ts";

const createdAt = "2026-11-29T00:00:00Z";
const user: Message = { role: "user", messageId: "u1", content: "老问题", createdAt };
const answer: AssistantMessage = {
	role: "assistant",
	messageId: "a1",
	content: "完成",
	reasoningContent: null,
	toolCalls: [],
	createdAt,
};
const prompt: Message = { ...user, messageId: "u2", content: "新问题" };
const readCall = { toolCallId: "read-1", toolName: "read", argumentsJson: "{}" };
const request: AssistantMessage = {
	...answer,
	messageId: "a2",
	content: null,
	reasoningContent: "检查文件",
	toolCalls: [readCall, { toolCallId: "bash-1", toolName: "bash", argumentsJson: "{}" }],
};
const first: Message = { role: "tool", messageId: "t1", toolCallId: "read-1", content: "正文", createdAt };
const second: Message = { role: "tool", messageId: "t2", toolCallId: "bash-1", content: "通过", createdAt };
const steer: Message = { ...user, messageId: "steer:1", content: "  继续\r\n" };

describe("历史消息分组", () => {
	it("两次工具调用与按调用顺序写入的结果形成一个连续块", () => {
		const messages = [user, answer, prompt, request, first, second, steer];
		const blocks = groupMessageBlocks(messages);
		expect(blocks.map(({ start, end }) => messages.slice(start, end).map(({ messageId }) => messageId))).toEqual([
			["u1"],
			["a1"],
			["u2"],
			["a2", "t1", "t2"],
			["steer:1"],
		]);
	});

	it.each([
		["缺少结果", [request, first]],
		["结果错位", [request, second, first]],
		["结果重复", [request, first, first]],
		["孤立结果", [user, first]],
		["用户打断工具块", [request, first, steer, second]],
		["调用 ID 重复", [{ ...request, toolCalls: [readCall, readCall] }, first, first]],
	] satisfies [string, readonly Message[]][])("拒绝%s", (_name, messages) => {
		expect(() => groupMessageBlocks(messages)).toThrow();
	});
});

describe("近期消息保留边界", () => {
	it("待响应的用户原文单独保留，工具块仍按近期预算选取", () => {
		const messages = [user, answer, prompt, request, first, second, steer];
		const pending = findPendingUserMessages(messages);
		expect(pending).toEqual([prompt, steer]);
		expect(selectRecentStart(messages, groupMessageBlocks(messages), new Set<Message>(pending), 0)).toBe(6);
	});

	it("剩余预算只够工具结果时不从块中间开始保留", () => {
		const messages = [user, request, first, second, answer, steer];
		const blocks = groupMessageBlocks(messages);
		const pending = new Set<Message>(findPendingUserMessages(messages));
		expect(selectRecentStart(messages, blocks, pending, 6)).toBe(4);
		expect(selectRecentStart(messages, blocks, pending, 20)).toBe(0);
	});
});

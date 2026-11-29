import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import { DefaultContextManager } from "../../src/context/manager.ts";
import { buildDeepSeekRequest } from "../../src/model/deepseek-adapter.ts";
import type { ContextCheckpoint, ContextRequest, HistorySnapshot } from "../../src/shared/context.ts";
import type { AssistantMessage, Message } from "../../src/shared/messages.ts";

const createdAt = "2026-11-29T00:00:00Z";
const system: Message = { role: "system", messageId: "sys", content: "规则", createdAt };
const user: Message = { role: "user", messageId: "u1", content: "旧任务", createdAt };
const answer: AssistantMessage = {
	role: "assistant",
	messageId: "a1",
	content: "完成",
	reasoningContent: null,
	toolCalls: [],
	createdAt,
};
const prompt: Message = { ...user, messageId: "u2", content: "新任务" };
const steer: Message = { ...user, messageId: "steer:1", content: "  保留这条补充\r\n" };
const toolReply: AssistantMessage = {
	...answer,
	messageId: "a2",
	content: null,
	reasoningContent: "  思考原文\r\n",
	toolCalls: [
		{ toolCallId: "read-1", toolName: "read", argumentsJson: '{ "path": "文档.md" }' },
		{ toolCallId: "read-2", toolName: "read", argumentsJson: '{"path":"代码.ts"}' },
	],
};
const first: Message = { role: "tool", messageId: "t1", toolCallId: "read-1", content: "第一份结果", createdAt };
const second: Message = { ...first, messageId: "t2", toolCallId: "read-2", content: "第二份结果" };
const checkpoint: ContextCheckpoint = {
	checkpointId: "cp-1",
	historyVersion: 2,
	coveredThroughMessageId: "a1",
	summary: "已完成旧任务。",
	createdAt,
};
const request: ContextRequest = { tools: [] };
const tools: ContextRequest["tools"] = [{ toolName: "read", description: "读", parametersSchema: Type.Object({}) }];
const signal = new AbortController().signal;

function snapshot(messages: readonly Message[], saved: ContextCheckpoint | null = null): HistorySnapshot {
	return { sessionId: "session-1", historyVersion: 10, messages, checkpoint: saved };
}

describe("DefaultContextManager", () => {
	it("已覆盖历史只通过摘要进入请求，保留工具块、思考原文和 steer", async () => {
		const input = snapshot([system, user, answer, prompt, toolReply, first, second, steer], checkpoint);
		const before = structuredClone(input);
		const manager = new DefaultContextManager({ contextWindow: 150_000 });
		const prepared = await manager.prepare(input, { ...request, tools }, signal);
		expect(prepared).toMatchObject({ historyVersion: 10, checkpoint });
		expect(prepared.messages).toEqual([
			system,
			expect.objectContaining({ role: "user", content: expect.stringContaining(checkpoint.summary) }),
			prompt,
			toolReply,
			first,
			second,
			steer,
		]);
		const wire = buildDeepSeekRequest({ requestId: "r1", messages: prepared.messages, tools });
		expect(wire.messages[3]).toMatchObject({ role: "assistant", reasoning_content: toolReply.reasoningContent });
		expect(input).toEqual(before);
	});

	it("没有摘要时保留全部历史，工具声明及助手思考占用预算", async () => {
		const assistant = { ...answer, reasoningContent: "中文思考" };
		const messages = [system, user, assistant, prompt];
		const prepared = await new DefaultContextManager({ contextWindow: 150_000 }).prepare(
			snapshot(messages),
			{ ...request, tools },
			signal,
		);
		// 系统 2、用户各 2、助手 4，模型可见的工具声明 34。
		expect(prepared).toMatchObject({ messages, checkpoint: null, estimatedInputTokens: 44 });
	});

	it.each([
		[{}, 82_416],
		[{ thinking: "disabled" }, 139_760],
		[{ thinking: "enabled", reasoningEffort: "max" }, 16_880],
		[{ thinking: "enabled", reasoningEffort: "max", maxOutputTokens: 1_000 }, 146_952],
	] satisfies [Partial<ContextRequest>, number][])("按请求配置 %j 预留输出 token", async (options, budget) => {
		const manager = new DefaultContextManager({ contextWindow: 150_000 });
		const prepared = await manager.prepare(snapshot([system, prompt]), { ...request, ...options }, signal);
		expect(prepared.inputBudgetTokens).toBe(budget);
	});

	it("恰好达到输入预算时允许发送", async () => {
		const manager = new DefaultContextManager({ contextWindow: 5, contextSafetyMarginTokens: 0 });
		const prepared = await manager.prepare(snapshot([system, prompt]), { ...request, maxOutputTokens: 1 }, signal);
		expect(prepared).toMatchObject({ estimatedInputTokens: 4, inputBudgetTokens: 4 });
	});

	it("近期预算放得下待响应工具块时只选择更旧的前缀", async () => {
		const old = { ...user, content: "旧".repeat(200) };
		const input = snapshot([system, old, answer, prompt, toolReply, first, second, steer]);
		const before = structuredClone(input);
		const manager = new DefaultContextManager({
			contextWindow: 100,
			contextSafetyMarginTokens: 0,
			keepRecentTokens: 100,
		});
		await expect(manager.prepare(input, { ...request, maxOutputTokens: 1 }, signal)).rejects.toMatchObject({
			code: "context_error",
			// 旧助手回复和待响应工具块都放得下，只有旧用户长消息进入摘要范围。
			details: { inputBudgetTokens: 99, suggestedCoveredThroughMessageId: "u1" },
		});
		expect(input).toEqual(before);
	});

	it("必留历史超过预算时不给出会切掉用户输入的压缩边界", async () => {
		const manager = new DefaultContextManager({ contextWindow: 5, contextSafetyMarginTokens: 0 });
		await expect(
			manager.prepare(snapshot([system, prompt, steer]), { ...request, maxOutputTokens: 1 }, signal),
		).rejects.toMatchObject({ code: "context_error", details: { suggestedCoveredThroughMessageId: null } });
	});

	it("单个 Run 内的大工具块可成为摘要材料，已有 checkpoint 仍保留用户输入和 steer 原文", async () => {
		const huge = { ...first, content: "大文件内容".repeat(1_000) };
		const recentCall: AssistantMessage = {
			...toolReply,
			messageId: "a3",
			toolCalls: [{ toolCallId: "read-3", toolName: "read", argumentsJson: '{"path":"recent.ts"}' }],
		};
		const recentResult: Message = { ...first, messageId: "t3", toolCallId: "read-3", content: "近期工具结果" };
		const latestSteer: Message = { ...steer, messageId: "steer:2", content: "  最近补充\r\n" };
		const messages = [system, prompt, steer, toolReply, huge, second, recentCall, recentResult, latestSteer];
		const input = snapshot(messages);
		const before = structuredClone(input);
		const manager = new DefaultContextManager({ contextWindow: 120, contextSafetyMarginTokens: 0 });
		const options = { ...request, maxOutputTokens: 1 };

		await expect(manager.prepare(input, options, signal)).rejects.toMatchObject({
			code: "context_error",
			details: { inputBudgetTokens: 119, suggestedCoveredThroughMessageId: "t2" },
		});
		const saved = { ...checkpoint, coveredThroughMessageId: "t2", summary: "已经读取大文件。" };
		const prepared = await manager.prepare(snapshot(messages, saved), options, signal);
		expect(prepared.messages).toEqual([
			system,
			expect.objectContaining({ content: expect.stringContaining(saved.summary) }),
			prompt,
			steer,
			recentCall,
			recentResult,
			latestSteer,
		]);
		expect(prepared.estimatedInputTokens).toBeLessThanOrEqual(prepared.inputBudgetTokens);
		expect(input).toEqual(before);

		const answered = await manager.prepare(snapshot([...messages, answer], saved), options, signal);
		expect(answered.messages.map(({ messageId }) => messageId)).toEqual([
			"sys",
			"summary:cp-1",
			"a3",
			"t3",
			"steer:2",
			"a1",
		]);
	});

	it("旧摘要参与预算，即使未覆盖的新消息本身放得下", async () => {
		const manager = new DefaultContextManager({ contextWindow: 25, contextSafetyMarginTokens: 0 });
		const options = { ...request, maxOutputTokens: 1 };
		expect((await manager.prepare(snapshot([system, prompt]), options, signal)).estimatedInputTokens).toBe(4);
		const saved = { ...checkpoint, summary: "旧".repeat(40) };
		await expect(
			manager.prepare(snapshot([system, user, answer, prompt], saved), options, signal),
		).rejects.toMatchObject({
			code: "context_error",
			details: { inputBudgetTokens: 24, suggestedCoveredThroughMessageId: null },
		});
	});

	it("checkpoint 可以落在工具块尾部，不能落在同一工具块中间", async () => {
		const manager = new DefaultContextManager({ contextWindow: 150_000 });
		const messages = [system, user, toolReply, first, second, answer, prompt];
		const saved = { ...checkpoint, coveredThroughMessageId: "t2" };
		const prepared = await manager.prepare(snapshot(messages, saved), request, signal);
		expect(prepared.messages.map(({ messageId }) => messageId)).toEqual(["sys", "summary:cp-1", "a1", "u2"]);
		const cut = { ...saved, coveredThroughMessageId: "t1" };
		await expect(manager.prepare(snapshot(messages, cut), request, signal)).rejects.toMatchObject({
			code: "context_error",
		});
	});

	it.each(["unknown", "sys"])("拒绝不在可覆盖历史中的覆盖点 %s", async (id) => {
		const manager = new DefaultContextManager({ contextWindow: 150_000 });
		const input = snapshot([system, user, answer, prompt, toolReply, first, second, steer], {
			...checkpoint,
			coveredThroughMessageId: id,
		});
		await expect(manager.prepare(input, request, signal)).rejects.toMatchObject({ code: "context_error" });
	});

	it.each([
		[{ contextWindow: 3.5 }, {}, "contextWindow"],
		[{ contextWindow: 150_000, contextSafetyMarginTokens: -1 }, {}, "contextSafetyMarginTokens"],
		[{ contextWindow: 150_000, keepRecentTokens: Number.NaN }, {}, "keepRecentTokens"],
		[{ contextWindow: 150_000 }, { maxOutputTokens: 0 }, "maxOutputTokens"],
		[{ contextWindow: 150_000 }, { maxOutputTokens: 393_217 }, "maxOutputTokens"],
		[{ contextWindow: 67_584 }, {}, "inputBudgetTokens"],
	] as const)("拒绝非法预算配置 %j %j", async (config, options, field) => {
		const manager = new DefaultContextManager(config);
		await expect(manager.prepare(snapshot([system, prompt]), { ...request, ...options }, signal)).rejects.toMatchObject(
			{
				code: "config_error",
				details: { field },
			},
		);
	});

	it("沿用同一前缀的 usage，已有新 checkpoint 后全量重估", async () => {
		const manager = new DefaultContextManager({ contextWindow: 150_000 });
		manager.observe(
			"session-1",
			null,
			{ ...request, requestId: "main", purpose: "agent", messages: [system, user] },
			{
				message: answer,
				finishReason: "stop",
				usageIncomplete: false,
				usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110, cacheHitTokens: 50, cacheMissTokens: 50 },
			},
		);
		const messages = [system, user, answer, prompt];
		expect((await manager.prepare(snapshot(messages), request, signal)).estimatedInputTokens).toBe(112);
		expect((await manager.prepare(snapshot(messages, checkpoint), request, signal)).estimatedInputTokens).toBeLessThan(
			110,
		);
	});

	it("已取消时保留原取消原因", async () => {
		const reason = new Error("用户取消");
		const manager = new DefaultContextManager({ contextWindow: 150_000 });
		await expect(manager.prepare(snapshot([system, prompt]), request, AbortSignal.abort(reason))).rejects.toBe(reason);
	});

	it("候选预览按当前消息全量估算，并保留本会话主请求基准，隔离其他会话", async () => {
		const manager = new DefaultContextManager({ contextWindow: 150_000 });
		const messages = [system, user, answer, prompt];
		manager.observe(
			"session-1",
			null,
			{ ...request, requestId: "main-1", purpose: "agent", messages: [system, user] },
			{
				message: answer,
				finishReason: "stop",
				usageIncomplete: false,
				usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110, cacheHitTokens: 0, cacheMissTokens: 100 },
			},
		);
		expect((await manager.prepare(snapshot(messages), request, signal)).estimatedInputTokens).toBe(112);
		expect((await manager.preview(snapshot(messages, checkpoint), request, signal)).estimatedInputTokens).toBeLessThan(
			110,
		);
		expect(
			(await manager.prepare({ ...snapshot(messages), sessionId: "session-2" }, request, signal)).estimatedInputTokens,
		).toBe(8);
		expect((await manager.prepare(snapshot(messages), request, signal)).estimatedInputTokens).toBe(112);
		manager.invalidate("session-1");
		expect((await manager.prepare(snapshot(messages), request, signal)).estimatedInputTokens).toBe(8);
	});
});

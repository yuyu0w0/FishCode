import { describe, expect, it } from "vitest";
import { type CompactionInput, Compactor } from "../../src/context/compactor.ts";
import { ModelRequestError, type ModelResponse } from "../../src/model/types.ts";
import type { HistorySnapshot } from "../../src/shared/context.ts";
import type { AssistantMessage, Message } from "../../src/shared/messages.ts";
import { ScriptedModel } from "../helpers/scripted-model.ts";

const createdAt = "2026-11-29T00:00:00Z";
const oldUser: Message = { role: "user", messageId: "u0", content: "已覆盖的旧请求", createdAt };
const oldAnswer: AssistantMessage = {
	role: "assistant",
	messageId: "a0",
	content: "已回应",
	reasoningContent: null,
	toolCalls: [],
	createdAt,
};
const user: Message = { ...oldUser, messageId: "u1", content: "修复会话恢复" };
const assistant: AssistantMessage = {
	...oldAnswer,
	messageId: "a1",
	content: null,
	toolCalls: [{ toolCallId: "c1", toolName: "bash", argumentsJson: '{"command":"npm run check"}' }],
};
const tool: Message = {
	role: "tool",
	messageId: "t1",
	toolCallId: "c1",
	content: "Bash 退出码 1\nERR_CHECKPOINT_MISSING",
	createdAt,
};
const answer: AssistantMessage = { ...oldAnswer, messageId: "a2", content: "检查失败，待修复" };
const pending: Message = { ...oldUser, messageId: "u2", content: "  请保留我的补充\r\n" };
const previousSummary = "保留公开接口。";
const snapshot: HistorySnapshot = {
	sessionId: "s1",
	historyVersion: 15,
	messages: [oldUser, oldAnswer, user, assistant, tool, answer, pending],
	checkpoint: {
		checkpointId: "cp1",
		historyVersion: 5,
		coveredThroughMessageId: "a0",
		summary: previousSummary,
		createdAt,
	},
};
const summary = [
	"## 目标\n修复会话恢复。",
	"## 约束与用户修正\n保留公开接口。",
	"## 进度\n修复未完成。",
	"## 关键决策\n继续定位 checkpoint 丢失原因。",
	"## 文件与代码定位\n未知。",
	"## 验证证据\nnpm run check 失败，ERR_CHECKPOINT_MISSING。",
	"## 下一步\n修复后重新验证。",
].join("\n\n");
const usage = { inputTokens: 400, outputTokens: 150, totalTokens: 550, cacheHitTokens: 0, cacheMissTokens: 400 };
const response: ModelResponse = {
	message: { ...oldAnswer, messageId: "new-summary", content: summary },
	finishReason: "stop",
	usage,
	usageIncomplete: false,
};
const inputs: CompactionInput = {
	snapshot,
	coveredThroughMessageId: "t1",
	model: "deepseek-v4-pro",
	focus: "保留失败证据",
	signal: new AbortController().signal,
};
const options = { contextWindow: 8_000 };

describe("单次上下文压缩", () => {
	it("用旧摘要和完整的未覆盖前缀发送一次摘要请求，并返回用量和覆盖边界", async () => {
		const model = new ScriptedModel([() => response]);
		const before = structuredClone(snapshot);
		const draft = await new Compactor(model, options).summarize(inputs);

		expect(model.requests).toHaveLength(1);
		const request = model.requests[0];
		expect(request).toMatchObject({
			model: "deepseek-v4-pro",
			purpose: "summary",
			thinking: "disabled",
			tools: [],
			maxOutputTokens: 2048,
		});
		expect(request?.messages.map(({ role }) => role)).toEqual(["system", "user"]);
		expect(JSON.parse(request?.messages[1]?.content ?? "")).toMatchObject({
			previousSummary,
			focus: "保留失败证据",
			messages: [{ messageId: "u1" }, { messageId: "a1" }, { messageId: "t1" }],
		});
		expect(draft).toMatchObject({
			historyVersion: 15,
			coveredThroughMessageId: "t1",
			summary,
			summaryCalls: 1,
			usage,
			usageIncomplete: false,
			inputBudgetTokens: 3_904,
		});
		expect(draft.estimatedInputTokens).toBeGreaterThan(0);
		expect(draft.estimatedInputTokens).toBeLessThan(draft.inputBudgetTokens);
		expect(snapshot).toEqual(before);
	});

	it("旧前缀整体仍超预算时零请求失败，必需用户原文不被裁剪或分段", async () => {
		const model = new ScriptedModel([]);
		const oversized = { ...user, content: "重要用户约束".repeat(2000) };
		const incoming = { ...snapshot, messages: [oldUser, oldAnswer, oversized, assistant, tool, answer, pending] };
		await expect(new Compactor(model, options).summarize({ ...inputs, snapshot: incoming })).rejects.toMatchObject({
			code: "context_error",
			details: { inputBudgetTokens: 3_904, estimatedInputTokens: expect.any(Number) },
		});
		expect(model.requests).toHaveLength(0);
	});

	it("长工具结果按提示词材料节选后仍可用一次请求生成摘要", async () => {
		const model = new ScriptedModel([() => response]);
		const detail = "调试日志".repeat(10000);
		const hugeTool = { ...tool, content: `Bash 退出码 1\n${detail}\n[完整日志：E:/logs/check.log]` };
		const incoming = { ...snapshot, messages: [oldUser, oldAnswer, user, assistant, hugeTool, answer, pending] };
		await new Compactor(model, options).summarize({ ...inputs, snapshot: incoming });
		expect(model.requests).toHaveLength(1);
		const material = model.requests[0]?.messages[1]?.content;
		expect(material).toContain("E:/logs/check.log");
		expect(material).not.toContain(detail);
	});

	it.each(["不存在", "a0", "a1", "u0"])("拒绝无效覆盖点 %s，不发请求", async (coveredThroughMessageId) => {
		const model = new ScriptedModel([]);
		await expect(new Compactor(model, options).summarize({ ...inputs, coveredThroughMessageId })).rejects.toMatchObject(
			{
				code: "context_error",
			},
		);
		expect(model.requests).toHaveLength(0);
	});

	it("没有旧摘要时只摘要首个连续前缀，并忽略主请求系统提示词", async () => {
		const model = new ScriptedModel([() => response]);
		const system: Message = { role: "system", messageId: "system", content: "主请求专用提示词", createdAt };
		await new Compactor(model, options).summarize({
			...inputs,
			coveredThroughMessageId: "a0",
			snapshot: { ...snapshot, messages: [system, ...snapshot.messages], checkpoint: null },
		});
		expect(JSON.parse(model.requests[0]?.messages[1]?.content ?? "")).toMatchObject({
			previousSummary: null,
			messages: [{ messageId: "u0" }, { messageId: "a0" }],
		});
	});

	it("当前 Run 尚未最终回答时，允许在整组工具结果之后压缩", async () => {
		const model = new ScriptedModel([() => response]);
		const secondCall = { toolCallId: "c2", toolName: "read", argumentsJson: '{"path":"another.ts"}' };
		const parallel = { ...assistant, toolCalls: [...assistant.toolCalls, secondCall] };
		const secondResult: Message = { ...tool, messageId: "t2", toolCallId: "c2", content: "第二份源码" };
		const current = {
			...snapshot,
			checkpoint: null,
			messages: [user, parallel, tool, secondResult, pending],
		};
		const compactor = new Compactor(model, options);
		await expect(compactor.summarize({ ...inputs, snapshot: current })).rejects.toMatchObject({
			code: "context_error",
		});
		expect(model.requests).toHaveLength(0);
		const draft = await compactor.summarize({ ...inputs, snapshot: current, coveredThroughMessageId: "t2" });
		expect(draft.coveredThroughMessageId).toBe("t2");
		expect(model.requests).toHaveLength(1);
		expect(JSON.parse(model.requests[0]?.messages[1]?.content ?? "")).toMatchObject({
			messages: [{ messageId: "u1" }, { messageId: "a1" }, { messageId: "t1" }, { messageId: "t2" }],
		});
	});

	it("摘要预算非正时返回配置错误", async () => {
		const model = new ScriptedModel([]);
		await expect(new Compactor(model, { contextWindow: 4096 }).summarize(inputs)).rejects.toMatchObject({
			code: "config_error",
		});
		expect(model.requests).toHaveLength(0);
	});

	it.each([
		["空内容", { ...response, message: { ...response.message, content: " \n " } }, "protocol_error"],
		[
			"残缺摘要",
			{ ...response, message: { ...response.message, content: summary.split("## 下一步")[0] ?? "" } },
			"protocol_error",
		],
		[
			"最后一节为空",
			{ ...response, message: { ...response.message, content: summary.replace("修复后重新验证。", "") } },
			"protocol_error",
		],
		["截断", { ...response, finishReason: "length" }, "output_truncated"],
		[
			"工具调用",
			{ ...response, finishReason: "tool_calls", message: { ...response.message, toolCalls: assistant.toolCalls } },
			"protocol_error",
		],
	] satisfies [string, ModelResponse, string][])("拒绝%s，并保留已经产生的用量", async (_name, invalid, code) => {
		const model = new ScriptedModel([() => invalid]);
		await expect(new Compactor(model, options).summarize(inputs)).rejects.toMatchObject({
			code,
			partial: { usage, message: { toolCalls: [] } },
		});
		expect(model.requests).toHaveLength(1);
	});

	it("摘要代码块内的二级标题只是正文", async () => {
		const content = summary.replace("未知。", "必要代码片段\n```md\n## 示例文档标题\n```");
		const model = new ScriptedModel([() => ({ ...response, message: { ...response.message, content } })]);
		expect((await new Compactor(model, options).summarize(inputs)).summary).toBe(content);
	});

	it("已取消时零请求，模型错误原样保留且不重试", async () => {
		const failure = new ModelRequestError(
			{ code: "transport_error", message: "流中断", retryable: true, details: null },
			response,
		);
		const reason = new Error("用户取消");
		const model = new ScriptedModel([
			() => {
				throw failure;
			},
		]);
		const compactor = new Compactor(model, options);
		await expect(compactor.summarize({ ...inputs, signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
		expect(model.requests).toHaveLength(0);
		await expect(compactor.summarize(inputs)).rejects.toBe(failure);
		expect(model.requests).toHaveLength(1);
	});

	it("模型响应后检测到取消时保留已知用量，不返回摘要草稿", async () => {
		const controller = new AbortController();
		const model = new ScriptedModel([
			(_request, { signal }) => {
				expect(signal).toBe(controller.signal);
				controller.abort();
				return response;
			},
		]);
		await expect(
			new Compactor(model, options).summarize({ ...inputs, signal: controller.signal }),
		).rejects.toMatchObject({
			code: "cancelled",
			partial: { usage },
		});
		expect(model.requests).toHaveLength(1);
	});
});

import { readFileSync } from "node:fs";
import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import {
	estimateMessageTokens,
	estimateTextTokens,
	TokenEstimator,
	type TokenEstimatorInput,
} from "../../src/context/token-estimator.ts";
import type { ModelResponse } from "../../src/model/types.ts";
import type { AssistantMessage, Message } from "../../src/shared/messages.ts";

const createdAt = "2026-11-28T00:00:00Z";
const system: Message = { role: "system", messageId: "s", content: "规则", createdAt };
const user: Message = { role: "user", messageId: "u", content: "abc中文", createdAt };
const assistant: AssistantMessage = {
	role: "assistant",
	messageId: "a",
	content: "好",
	reasoningContent: "分析",
	toolCalls: [],
	createdAt,
};
const input: TokenEstimatorInput = { sessionId: "session-1", checkpointId: null, messages: [system, user] };
const response: ModelResponse = {
	message: assistant,
	finishReason: "stop",
	usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120, cacheHitTokens: 80, cacheMissTokens: 20 },
	usageIncomplete: false,
};
const continued: TokenEstimatorInput = { ...input, messages: [...input.messages, assistant] };

describe("混合文本与消息估算", () => {
	it.each([
		["", 0],
		["a", 1],
		["abcdefghij", 3],
		["中文", 2],
		["abc中文", 3],
		["𠮷𠮷𠮷", 2],
		["😀😀😀", 1],
		["a\r\nb", 2],
		["a\nb", 1],
		["    ", 2],
		["e\u0301", 1],
	] as const)("按码点和原始空白计算 %j → %i", (text, expected) => {
		expect(estimateTextTokens(text)).toBe(expected);
	});

	it("汇总整条助手消息后取整，思考和多个原始参数均计入", () => {
		const message: AssistantMessage = {
			...assistant,
			content: "a",
			reasoningContent: "中",
			toolCalls: [
				{ toolCallId: "long-internal-call-id", toolName: "read", argumentsJson: '{"x":"中"}' },
				{ toolCallId: "b", toolName: "bash", argumentsJson: "{" },
			],
		};
		// 6 个十分之一来自汉字思考，正文 3，两个工具名 24，参数 30 + 3。
		expect(estimateMessageTokens(message)).toBe(7);
		expect(estimateMessageTokens({ ...message, messageId: "other", createdAt: "changed" })).toBe(7);
		expect(message.toolCalls[1]?.argumentsJson).toBe("{");
	});

	it("空助手内容不伪造 token，工具结果与摘要按正文估算", () => {
		expect(estimateMessageTokens({ ...assistant, content: null, reasoningContent: null })).toBe(0);
		expect(estimateMessageTokens({ role: "tool", messageId: "t", toolCallId: "c", content: "结果", createdAt })).toBe(
			2,
		);
		expect(estimateMessageTokens({ ...user, content: "摘要" })).toBe(2);
	});

	it("全量计入系统、摘要、历史、思考与模型可见工具 schema", () => {
		const estimator = new TokenEstimator();
		const tool = {
			toolName: "read" as const,
			description: "读",
			parametersSchema: Type.Object({}),
			executionMode: "parallel",
			execute: () => {
				throw new Error("不能执行工具");
			},
		};
		const estimate = estimator.estimate({
			...continued,
			messages: [system, { ...user, content: "摘要" }, user, assistant],
			tools: [tool],
		});
		// 单条声明为 110 个 ASCII 码点和 1 个汉字：34 token；消息合计 9。
		expect(estimate).toEqual({ tokens: 43, source: "mixed", usageTokens: 0, estimatedTokens: 43 });
	});

	it("摘要输入不计工具声明，且不复用主请求基准", () => {
		const estimator = new TokenEstimator();
		estimator.observe(input, response);
		expect(
			estimator.estimate({
				...continued,
				purpose: "summary",
				tools: [{ toolName: "read", description: "读", parametersSchema: Type.Object({}) }],
			}),
		).toEqual({ tokens: 7, source: "mixed", usageTokens: 0, estimatedTokens: 7 });
	});
});

describe("单次请求 usage 基准", () => {
	it("用输入加输出作为基准，只估算新增工具结果和 steer，不重复加缓存", () => {
		const estimator = new TokenEstimator();
		const result: ModelResponse = {
			...response,
			finishReason: "tool_calls",
			message: {
				...assistant,
				toolCalls: [
					{ toolCallId: "c1", toolName: "read", argumentsJson: '{"path":"a.ts"}' },
					{ toolCallId: "c2", toolName: "read", argumentsJson: '{"path":"b.ts"}' },
				],
			},
		};
		estimator.observe(input, result);
		const withCalls = { ...input, messages: [...input.messages, result.message] };
		const tail: Message[] = [
			{ role: "tool", messageId: "t1", toolCallId: "c1", content: "结果", createdAt },
			{ role: "tool", messageId: "t2", toolCallId: "c2", content: "abcdefghij", createdAt },
			{ ...user, messageId: "steer-1", content: "继续" },
		];
		expect(estimator.estimate({ ...withCalls, messages: [...withCalls.messages, ...tail] })).toEqual({
			tokens: 127,
			source: "usage-plus-tail",
			usageTokens: 120,
			estimatedTokens: 7,
		});
		expect(estimator.estimate(withCalls).tokens).toBe(120);
	});

	it("下一次正常响应替换基准，不累加之前的请求消耗", () => {
		const estimator = new TokenEstimator();
		estimator.observe(input, response);
		const next = {
			...response,
			message: { ...assistant, messageId: "a2" },
			usage: { ...response.usage, inputTokens: 130, outputTokens: 10, totalTokens: 140 },
		};
		estimator.observe(continued, next);
		expect(estimator.estimate({ ...continued, messages: [...continued.messages, next.message] }).tokens).toBe(140);
	});

	it("默认参数与显式默认值相同，内部时间戳变化不废弃基准", () => {
		const estimator = new TokenEstimator();
		estimator.observe(input, response);
		expect(
			estimator.estimate({
				...continued,
				model: "deepseek-flash",
				thinking: "enabled",
				reasoningEffort: "high",
				purpose: "agent",
				tools: [],
				messages: continued.messages.map((message) => ({ ...message, createdAt: "later" })),
			}).source,
		).toBe("usage-plus-tail");
	});

	it.each([
		["会话", { sessionId: "session-2" }],
		["checkpoint", { checkpointId: "checkpoint-2" }],
		["模型", { model: "deepseek-v4-pro" }],
		["思考模式", { thinking: "disabled" }],
		["思考强度", { reasoningEffort: "max" }],
		["系统提示词", { messages: [{ ...system, content: "新规则" }, user, assistant] }],
		["旧用户要求", { messages: [system, { ...user, content: "新要求" }, assistant] }],
		["助手思考", { messages: [system, user, { ...assistant, reasoningContent: "变化" }] }],
		["覆盖消息 ID", { messages: [system, user, { ...assistant, messageId: "different" }] }],
		["历史裁剪", { messages: [user, assistant] }],
		["新增声明", { tools: [{ toolName: "read", description: "读", parametersSchema: Type.Object({}) }] }],
	] satisfies [string, Partial<TokenEstimatorInput>][])("%s 改变后全量回退", (_name, changed) => {
		const estimator = new TokenEstimator();
		estimator.observe(input, response);
		const estimate = estimator.estimate({ ...continued, ...changed });
		expect(estimate.source).toBe("mixed");
		expect(estimate.usageTokens).toBe(0);
	});

	it("原地修改 schema 也会废弃旧指纹", () => {
		const schema = Type.Object({ path: Type.String() });
		const withTools = { ...input, tools: [{ toolName: "read" as const, description: "读", parametersSchema: schema }] };
		const estimator = new TokenEstimator();
		estimator.observe(withTools, response);
		schema.properties.path = Type.String({ description: "变化后的字段说明" });
		expect(estimator.estimate({ ...withTools, messages: continued.messages }).source).toBe("mixed");
	});

	it.each(["argumentsJson", "toolCallId"] as const)("工具调用的 %s 改变后基准失效", (field) => {
		const call = { toolCallId: "c1", toolName: "read", argumentsJson: "{}" };
		const result: ModelResponse = {
			...response,
			finishReason: "tool_calls",
			message: { ...assistant, toolCalls: [call] },
		};
		const estimator = new TokenEstimator();
		estimator.observe(input, result);
		expect(estimator.estimate({ ...input, messages: [...input.messages, result.message] }).tokens).toBe(120);
		call[field] = "changed";
		expect(estimator.estimate({ ...input, messages: [...input.messages, result.message] }).source).toBe("mixed");
	});

	it("压缩后显式失效，重估新摘要，直到新主请求产生 usage", () => {
		const estimator = new TokenEstimator();
		estimator.observe(input, response);
		estimator.invalidate();
		expect(estimator.estimate(continued).source).toBe("mixed");
		const compacted = { ...input, checkpointId: "cp", messages: [system, { ...user, content: "摘要" }] };
		expect(estimator.estimate(compacted).tokens).toBe(4);
		estimator.observe(compacted, response);
		expect(estimator.estimate({ ...compacted, messages: [...compacted.messages, assistant] }).source).toBe(
			"usage-plus-tail",
		);
	});

	it("摘要响应不覆盖主请求基准", () => {
		const estimator = new TokenEstimator();
		estimator.observe(input, response);
		estimator.observe(
			{ ...input, purpose: "summary" },
			{ ...response, usage: { ...response.usage, inputTokens: 999, totalTokens: 1019 } },
		);
		expect(estimator.estimate(continued).tokens).toBe(120);
	});

	it.each([
		["不完整", { usageIncomplete: true }],
		["缺少输入", { usage: { ...response.usage, inputTokens: null } }],
		["缺少输出", { usage: { ...response.usage, outputTokens: null } }],
		["负数", { usage: { ...response.usage, inputTokens: -1, totalTokens: 19 } }],
		["非整数", { usage: { ...response.usage, inputTokens: 0.5, totalTokens: 20.5 } }],
		["NaN", { usage: { ...response.usage, outputTokens: Number.NaN } }],
		[
			"溢出",
			{ usage: { ...response.usage, inputTokens: Number.MAX_SAFE_INTEGER, totalTokens: Number.MAX_SAFE_INTEGER + 20 } },
		],
		["总量矛盾", { usage: { ...response.usage, totalTokens: 999 } }],
		["全零", { usage: { ...response.usage, inputTokens: 0, outputTokens: 0, totalTokens: 0 } }],
		["截断", { finishReason: "length" }],
		["中止", { finishReason: "aborted" }],
		["缺少结束原因", { finishReason: null }],
		["缺少调用", { finishReason: "tool_calls" }],
		[
			"停止却带调用",
			{ message: { ...assistant, toolCalls: [{ toolCallId: "c", toolName: "read", argumentsJson: "{}" }] } },
		],
	] satisfies [string, Partial<ModelResponse>][])("%s 的响应不能建立或覆盖有效基准", (_name, changed) => {
		const estimator = new TokenEstimator();
		estimator.observe(input, { ...response, ...changed });
		expect(estimator.estimate(continued).source).toBe("mixed");
		estimator.observe(input, response);
		estimator.observe(input, { ...response, ...changed });
		expect(estimator.estimate(continued).tokens).toBe(120);
	});

	it("零输出可以使用，已包含响应的请求不能再次记录同一助手消息", () => {
		const estimator = new TokenEstimator();
		estimator.observe(input, { ...response, usage: { ...response.usage, outputTokens: 0, totalTokens: 100 } });
		expect(estimator.estimate(continued).tokens).toBe(100);
		estimator.observe(continued, response);
		expect(estimator.estimate(continued).tokens).toBe(100);
	});
});

interface ExperimentFixture {
	cases: { id: string; text: string; actualTokens: number; mixedTokens: number; quarterTokens: number }[];
}
const experiment = JSON.parse(
	readFileSync(new URL("../fixtures/context/token-estimation.json", import.meta.url), "utf8"),
) as ExperimentFixture;

describe("官方本地分词实验的固定回归样本", () => {
	it.each(experiment.cases)("$id 的混合估算与实验一致", (fixture) => {
		expect(estimateTextTokens(fixture.text)).toBe(fixture.mixedTokens);
	});

	it("中文样本比 /4 更接近分词结果，但保留随机文本低估和英文高估证据", () => {
		const chinese = experiment.cases.filter((fixture) =>
			["chinese_prose", "reasoning_chinese", "rolling_summary"].includes(fixture.id),
		);
		expect(chinese).toHaveLength(3);
		for (const fixture of chinese) {
			expect(Math.abs(estimateTextTokens(fixture.text) - fixture.actualTokens)).toBeLessThan(
				Math.abs(fixture.quarterTokens - fixture.actualTokens),
			);
		}
		const encoded = experiment.cases.find((fixture) => fixture.id === "random_base64");
		const english = experiment.cases.find((fixture) => fixture.id === "english_prose");
		expect(encoded).toBeDefined();
		expect(english).toBeDefined();
		if (!encoded || !english) throw new Error("实验夹具不完整");
		expect(estimateTextTokens(encoded.text)).toBeLessThan(encoded.actualTokens * 0.5);
		expect(estimateTextTokens(english.text)).toBeGreaterThan(english.actualTokens * 1.5);
	});
});

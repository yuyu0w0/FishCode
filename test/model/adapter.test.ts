import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import { buildDeepSeekRequest, parseDeepSeekUsage } from "../../src/model/deepseek-adapter.ts";
import type { Message } from "../../src/shared/messages.ts";

const user: Message = {
	messageId: "u1",
	role: "user",
	content: "查看文件",
	createdAt: "2026-10-29T00:00:00.000Z",
};

describe("DeepSeek request adaptation", () => {
	it("uses Flash with explicit thinking, high effort and the official thinking output default", () => {
		expect(buildDeepSeekRequest({ requestId: "r1", messages: [user] })).toMatchObject({
			model: "deepseek-flash",
			messages: [{ role: "user", content: "查看文件" }],
			stream: true,
			thinking: { type: "enabled" },
			reasoning_effort: "high",
			max_tokens: 65536,
		});
	});

	it.each([
		["disabled", "high", 8192],
		["enabled", "low", 65536],
		["enabled", "high", 65536],
		["enabled", "max", 131072],
	] as const)("defaults max_tokens for thinking=%s effort=%s to %i", (thinking, reasoningEffort, expected) => {
		expect(buildDeepSeekRequest({ requestId: "r1", messages: [user], thinking, reasoningEffort }).max_tokens).toBe(
			expected,
		);
	});

	it.each([1, 1000, 393216])("lets an explicit output budget %i override every mode", (maxOutputTokens) => {
		for (const reasoningEffort of ["low", "high", "max"] as const)
			expect(
				buildDeepSeekRequest({ requestId: "r1", messages: [user], reasoningEffort, maxOutputTokens }).max_tokens,
			).toBe(maxOutputTokens);
	});

	it.each(["deepseek-flash", "deepseek-v4-pro"] as const)("sends %s without changing the official ID", (model) => {
		expect(buildDeepSeekRequest({ requestId: "r1", model, messages: [user] }).model).toBe(model);
	});

	it.each(["low", "high", "max"] as const)("sends enabled thinking with %s effort", (reasoningEffort) => {
		expect(buildDeepSeekRequest({ requestId: "r1", messages: [user], reasoningEffort })).toMatchObject({
			thinking: { type: "enabled" },
			reasoning_effort: reasoningEffort,
		});
	});

	it("disables thinking explicitly and omits effort", () => {
		const body = buildDeepSeekRequest({
			requestId: "r1",
			messages: [user],
			thinking: "disabled",
			reasoningEffort: "max",
		});
		expect(body.thinking).toEqual({ type: "disabled" });
		expect(body).not.toHaveProperty("reasoning_effort");
	});

	it("keeps all historical reasoning and call IDs while exporting only tool declarations", () => {
		const messages: Message[] = [
			user,
			{
				messageId: "a1",
				role: "assistant",
				content: null,
				reasoningContent: "先读代码",
				toolCalls: [{ toolCallId: "call-1", toolName: "read", argumentsJson: '{"path":"a.ts"}' }],
				createdAt: user.createdAt,
			},
			{ messageId: "t1", role: "tool", toolCallId: "call-1", content: "代码", createdAt: user.createdAt },
			{
				messageId: "a2",
				role: "assistant",
				content: "已读取",
				reasoningContent: "无需更多工具",
				toolCalls: [],
				createdAt: user.createdAt,
			},
			{ ...user, messageId: "u2", content: "继续" },
		];
		const schema = Type.Object({ path: Type.String() });
		const tool = {
			toolName: "read" as const,
			description: "Read text",
			parametersSchema: schema,
			execute: () => {
				throw new Error("Must never execute");
			},
		};
		const body = buildDeepSeekRequest({ requestId: "r1", messages, tools: [tool] });
		expect(body.messages).toEqual([
			{ role: "user", content: "查看文件" },
			{
				role: "assistant",
				content: null,
				reasoning_content: "先读代码",
				tool_calls: [{ id: "call-1", type: "function", function: { name: "read", arguments: '{"path":"a.ts"}' } }],
			},
			{ role: "tool", tool_call_id: "call-1", content: "代码" },
			{ role: "assistant", content: "已读取", reasoning_content: "无需更多工具" },
			{ role: "user", content: "继续" },
		]);
		expect(body.tools).toEqual([
			{ type: "function", function: { name: "read", description: "Read text", parameters: schema } },
		]);
		expect(JSON.stringify(body)).not.toContain("execute");
		expect(messages[1]).toHaveProperty("reasoningContent", "先读代码");
	});

	it("uses the non-thinking default for a summary without an explicit budget", () => {
		const body = buildDeepSeekRequest({
			requestId: "s1",
			purpose: "summary",
			messages: [user],
			reasoningEffort: "max",
		});
		expect(body).toMatchObject({ max_tokens: 8192, thinking: { type: "disabled" } });
	});

	it("uses a separate summary output budget with no tools or thinking", () => {
		const body = buildDeepSeekRequest({
			requestId: "s1",
			purpose: "summary",
			messages: [user],
			maxOutputTokens: 2048,
			tools: [{ toolName: "read", description: "Read", parametersSchema: Type.Object({}) }],
		});
		expect(body).toMatchObject({ max_tokens: 2048, thinking: { type: "disabled" } });
		expect(body).not.toHaveProperty("tools");
		expect(body).not.toHaveProperty("reasoning_effort");
	});

	it("omits historical reasoning when no tools are declared", () => {
		const body = buildDeepSeekRequest({
			requestId: "r1",
			messages: [
				user,
				{
					messageId: "a1",
					role: "assistant",
					content: "答案",
					reasoningContent: "思考",
					toolCalls: [],
					createdAt: user.createdAt,
				},
			],
		});
		expect(body.messages[1]).toEqual({ role: "assistant", content: "答案" });
	});

	it.each([0, -1, 1.5, 393217, Number.NaN, Number.POSITIVE_INFINITY])(
		"rejects invalid output budget %s as a configuration error",
		(maxOutputTokens) => {
			expect(() => buildDeepSeekRequest({ requestId: "r1", messages: [user], maxOutputTokens })).toThrow(
				expect.objectContaining({ code: "config_error", retryable: false, details: { field: "maxOutputTokens" } }),
			);
		},
	);

	it("rejects an unsupported model as a configuration error before creating an API request", () => {
		expect(() =>
			buildDeepSeekRequest({
				requestId: "r1",
				messages: [user],
				// @ts-expect-error Exercise the runtime boundary for callers outside TypeScript.
				model: "deepseek-old",
			}),
		).toThrow(expect.objectContaining({ code: "config_error", details: { field: "model" } }));
	});

	it("rejects an unsupported reasoning effort as a configuration error", () => {
		expect(() =>
			buildDeepSeekRequest({
				requestId: "r1",
				messages: [user],
				// @ts-expect-error Runtime boundary: the project expresses "none" through thinking=disabled.
				reasoningEffort: "none",
			}),
		).toThrow(expect.objectContaining({ code: "config_error", details: { field: "reasoningEffort" } }));
	});

	it("rejects duplicate tool declarations as a configuration error", () => {
		const tool = { toolName: "read" as const, description: "Read", parametersSchema: Type.Object({}) };
		expect(() => buildDeepSeekRequest({ requestId: "r1", messages: [user], tools: [tool, tool] })).toThrow(
			expect.objectContaining({ code: "config_error", details: { field: "tools" } }),
		);
	});
});

describe("DeepSeek usage adaptation", () => {
	it("preserves unknown usage instead of inventing zero", () => {
		expect(parseDeepSeekUsage(undefined)).toEqual({
			inputTokens: null,
			outputTokens: null,
			totalTokens: null,
			cacheHitTokens: null,
			cacheMissTokens: null,
		});
	});

	it("maps cache subdivisions without adding them to total tokens", () => {
		expect(
			parseDeepSeekUsage({
				prompt_tokens: 100,
				completion_tokens: 20,
				total_tokens: 120,
				prompt_cache_hit_tokens: 80,
				prompt_cache_miss_tokens: 20,
			}),
		).toEqual({
			inputTokens: 100,
			outputTokens: 20,
			totalTokens: 120,
			cacheHitTokens: 80,
			cacheMissTokens: 20,
		});
	});

	it("keeps missing counters unknown in a partial usage report", () => {
		expect(parseDeepSeekUsage({ prompt_tokens: 12 })).toEqual({
			inputTokens: 12,
			outputTokens: null,
			totalTokens: null,
			cacheHitTokens: null,
			cacheMissTokens: null,
		});
	});

	it.each([-1, "10", Number.NaN, 1.5])("rejects invalid counters %s", (prompt_tokens) => {
		expect(() => parseDeepSeekUsage({ prompt_tokens })).toThrow();
	});
});

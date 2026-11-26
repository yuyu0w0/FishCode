import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentLoop, type AgentLoopDependencies } from "../../src/agent/agent-loop.ts";
import { buildSystemPrompt } from "../../src/agent/system-prompt.ts";
import { ModelRequestError, type ModelResponse } from "../../src/model/types.ts";
import { createFileAccess } from "../../src/platform/file-access.ts";
import { createWorkspace } from "../../src/platform/workspace.ts";
import type { ContextManager, HistorySnapshot } from "../../src/shared/context.ts";
import type { AgentEvent } from "../../src/shared/events.ts";
import type { AssistantMessage, ToolCall } from "../../src/shared/messages.ts";
import { type ExecuteBatchOptions, executeBatch } from "../../src/tool-runtime/execute-batch.ts";
import { ToolRegistry } from "../../src/tool-runtime/registry.ts";
import { createEditTool } from "../../src/tools/edit.ts";
import { createReadTool } from "../../src/tools/read.ts";
import { FakeClock } from "../helpers/fake-clock.ts";
import { InMemoryHistory } from "../helpers/in-memory-history.ts";
import { type ModelStep, ScriptedModel } from "../helpers/scripted-model.ts";

const startedAt = "2026-01-01T00:00:00.000Z";
const usage = { inputTokens: 10, outputTokens: 2, totalTokens: 12, cacheHitTokens: null, cacheMissTokens: null };
const original = "export const answer = 1;\n";
let root: string;
let target: string;

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "fishcode-loop-"));
	target = join(root, "answer.ts");
	await writeFile(target, original);
});

afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

function call(toolCallId: string, toolName: string, args: object): ToolCall {
	return { toolCallId, toolName, argumentsJson: JSON.stringify(args) };
}

function reply(messageId: string, toolCalls: readonly ToolCall[] = [], content: string | null = null): ModelResponse {
	return {
		message: { role: "assistant", messageId, content, reasoningContent: null, toolCalls, createdAt: startedAt },
		finishReason: toolCalls.length ? "tool_calls" : "stop",
		usage,
		usageIncomplete: true,
	};
}

function edit(toolCallId: string, before: number, after: number): ToolCall {
	return call(toolCallId, "edit", { path: "answer.ts", edits: [{ oldText: `= ${before}`, newText: `= ${after}` }] });
}

function deferred<T>() {
	let resolve: (value: T) => void = () => {};
	const promise = new Promise<T>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

async function setup(
	steps: readonly ModelStep[],
	registry?: ToolRegistry,
	{
		observe,
		...runOptions
	}: Partial<Pick<AgentLoopDependencies, "clock" | "limits" | "onEventObserverError">> & {
		observe?: (event: AgentEvent) => void | Promise<void>;
	} = {},
) {
	if (!registry) {
		const workspace = await createWorkspace(root);
		const files = createFileAccess(workspace);
		registry = new ToolRegistry();
		registry.register(createReadTool(files));
		registry.register(createEditTool(workspace, { files }));
		registry.register({
			toolName: "bash",
			description: "根据当前文件内容返回确定的检查结果",
			parametersSchema: Type.Object({ command: Type.String() }),
			executionMode: "sequential",
			async execute() {
				const success = (await readFile(target, "utf8")) === "export const answer = 42;\n";
				const content = success ? "退出码 0，检查通过" : "退出码 1，期望 answer 为 42";
				return {
					status: success ? "success" : "error",
					sideEffectStatus: "none",
					content,
					details: { exitCode: success ? 0 : 1 },
					error: success ? null : { code: "tool_error", message: content, retryable: false, details: null },
				};
			},
		});
	}
	const model = new ScriptedModel(steps);
	const history = new InMemoryHistory();
	const events: AgentEvent[] = [];
	const prepare = vi.fn<ContextManager["prepare"]>(async (snapshot: HistorySnapshot) => ({
		...snapshot,
		estimatedInputTokens: 0,
		inputBudgetTokens: 1_000,
	}));
	const systemPrompt = buildSystemPrompt({
		workspaceRoot: root,
		platform: "linux",
		shell: "bash",
		toolNames: registry.getModelTools().map((tool) => tool.toolName),
		projectRules: null,
	});
	const runDef = { sessionId: "session", workspaceRoot: root, prompt: "修复失败的测试" };
	const dispatch = vi.fn(executeBatch);
	const loop = new AgentLoop({
		model,
		registry,
		executeBatch: dispatch,
		context: { prepare },
		history,
		events: {
			publish(event) {
				events.push(event);
				return Promise.resolve(observe?.(event));
			},
		},
		clock: new FakeClock(),
		systemPrompt,
		...runOptions,
	});
	return { model, loop, history, runDef, prepare, systemPrompt, events, dispatch };
}

async function waitForRunEnd(events: readonly AgentEvent[], runId: string): Promise<void> {
	await vi.waitFor(() => expect(events.some((event) => event.type === "run_end" && event.runId === runId)).toBe(true));
}

describe("AgentLoop", () => {
	it("用六轮完成读取、修改、失败检查、修复、成功检查和最终回答", async () => {
		const { loop, runDef, model, history, prepare, systemPrompt, events, dispatch } = await setup([
			() => reply("a1", [call("r1", "read", { path: "answer.ts" })]),
			() => reply("a2", [edit("e1", 1, 2)]),
			() => reply("a3", [call("b1", "bash", { command: "check" })]),
			() => reply("a4", [edit("e2", 2, 42)]),
			() => reply("a5", [call("b2", "bash", { command: "check" })]),
			() => reply("a6", [], "已修复，检查通过。"),
		]);
		const execute = dispatch.getMockImplementation() ?? executeBatch;
		dispatch.mockImplementation(async (...args) => {
			const snapshot = await history.readSnapshot(runDef.sessionId);
			expect(snapshot.messages.at(-1)).toMatchObject({ role: "assistant", toolCalls: args[1] });
			return execute(...args);
		});

		const result = await loop.run(runDef);
		const snapshot = await history.readSnapshot(runDef.sessionId);
		expect(await readFile(target, "utf8")).toBe("export const answer = 42;\n");
		expect(result).toMatchObject({
			stopReason: "model_stop",
			modelFinishReason: "stop",
			finalMessageId: "a6",
			modelAttemptCount: 6,
			usage: { inputTokens: 60, outputTokens: 12, totalTokens: 72, cacheHitTokens: null },
			usageIncomplete: true,
		});
		expect(result.toolResults.map((tool) => [tool.toolCallId, tool.status, tool.details?.exitCode])).toEqual([
			["r1", "success", undefined],
			["e1", "success", undefined],
			["b1", "error", 1],
			["e2", "success", undefined],
			["b2", "success", 0],
		]);
		expect(model.requests.map(({ messages }) => messages.length)).toEqual([2, 4, 6, 8, 10, 12]);
		for (const [i, request] of model.requests.entries()) {
			expect(request.messages[0]).toEqual({
				role: "system",
				messageId: "system",
				createdAt: startedAt,
				content: systemPrompt,
			});
			expect(prepare.mock.calls[i]?.[0].messages[0]).toEqual(request.messages[0]);
			expect(request.tools?.map((tool) => tool.toolName)).toEqual(["read", "edit", "bash"]);
		}
		expect(model.requests[3]?.messages.at(-1)).toMatchObject({
			role: "tool",
			toolCallId: "b1",
			content: "退出码 1，期望 answer 为 42",
		});
		expect(snapshot.messages.map((message) => message.role)).toEqual([
			"user",
			"assistant",
			"tool",
			"assistant",
			"tool",
			"assistant",
			"tool",
			"assistant",
			"tool",
			"assistant",
			"tool",
			"assistant",
		]);
		expect(snapshot.messages.flatMap((message) => (message.role === "tool" ? [message.toolCallId] : []))).toEqual([
			"r1",
			"e1",
			"b1",
			"e2",
			"b2",
		]);
		await waitForRunEnd(events, result.runId);
		expect(events.at(-1)).toMatchObject({ type: "run_end", runId: result.runId, payload: { result } });
	});

	it("模型断流后保留已完成的编辑，丢弃残缺响应且不重放", async () => {
		const { loop, history, runDef, model, events, dispatch } = await setup([
			() => reply("a1", [edit("e1", 1, 2)]),
			async ({ requestId }, { onEvent }) => {
				await onEvent?.({
					type: "model_delta",
					payload: { requestId, attemptId: "second", channel: "content", text: "半截文本" },
				});
				throw new ModelRequestError(
					{ code: "transport_error", message: "连接中断", retryable: true, details: null },
					{ ...reply("partial", [edit("never", 2, 3)], "半截文本"), finishReason: null },
				);
			},
		]);

		const result = await loop.run(runDef);
		expect(result).toMatchObject({
			stopReason: "model_error",
			modelFinishReason: null,
			modelAttemptCount: 2,
			finalMessageId: null,
		});
		const recorded = history.readEntries(runDef.sessionId).at(-1);
		expect(recorded).toMatchObject({
			type: "run_end",
			payload: {
				result: { error: { code: "transport_error", message: "连接中断", retryable: true, details: null } },
			},
		});
		expect(result.toolResults.map(({ toolCallId }) => toolCallId)).toEqual(["e1"]);
		expect(await readFile(target, "utf8")).toBe("export const answer = 2;\n");
		expect(model.requests).toHaveLength(2);
		expect(dispatch).toHaveBeenCalledTimes(1);
		const { messages } = await history.readSnapshot(runDef.sessionId);
		expect(messages.map(({ role }) => role)).toEqual(["user", "assistant", "tool"]);
		await waitForRunEnd(events, result.runId);
		expect(events.some((event) => event.type === "model_delta")).toBe(true);
	});

	it("助手调用写入历史失败时不启动工具", async () => {
		const { loop, runDef, history, model, dispatch, events } = await setup([() => reply("a1", [edit("e1", 1, 2)])]);
		const append = history.append.bind(history);
		vi.spyOn(history, "append").mockImplementation(async (entry) => {
			if (entry.type === "message_committed" && entry.payload.message.role === "assistant") throw new Error("写入失败");
			return append(entry);
		});

		const result = await loop.run(runDef);
		expect(result).toMatchObject({
			stopReason: "persistence_error",
			error: { code: "persistence_error" },
		});
		expect(await readFile(target, "utf8")).toBe(original);
		expect(model.requests).toHaveLength(1);
		expect(dispatch).not.toHaveBeenCalled();
		await waitForRunEnd(events, result.runId);
		expect(events.map(({ seq, type }) => [seq, type])).toEqual([
			[1, "run_start"],
			[2, "turn_start"],
			[3, "turn_end"],
			[4, "run_end"],
		]);
	});

	it.each([
		["length", "output_truncated", "output_truncated"],
		["content_filter", "model_error", "content_filtered"],
		["insufficient_system_resource", "model_error", "provider_overloaded"],
		["aborted", "model_error", "transport_error"],
		[null, "model_error", "transport_error"],
	] as const)("模型返回异常结束原因 %s 时不提交响应或派发工具", async (finishReason, stopReason, code) => {
		const { loop, runDef, history, dispatch } = await setup([
			() => ({ ...reply("a1", [edit("e1", 1, 2)]), finishReason }),
		]);
		expect(await loop.run(runDef)).toMatchObject({ stopReason, modelFinishReason: finishReason, error: { code } });
		expect((await history.readSnapshot(runDef.sessionId)).messages.map(({ role }) => role)).toEqual(["user"]);
		expect(dispatch).not.toHaveBeenCalled();
	});

	it("工具副作用未知时补齐工具结果并停止模型请求", async () => {
		const registry = new ToolRegistry();
		registry.register({
			toolName: "edit",
			description: "写入后丢失结果",
			parametersSchema: Type.Object({}),
			executionMode: "sequential",
			async execute() {
				await writeFile(target, "写入已经发生");
				throw new Error("结果丢失");
			},
		});
		const { loop, model, history, runDef } = await setup(
			[() => reply("a1", [call("e1", "edit", {}), call("e2", "edit", {})])],
			registry,
		);

		const result = await loop.run(runDef);
		expect(result.stopReason).toBe("tool_effect_unknown");
		expect(result.toolResults.map(({ status }) => status)).toEqual(["unknown", "not_started"]);
		expect(model.requests).toHaveLength(1);
		expect((await history.readSnapshot(runDef.sessionId)).messages.slice(-2)).toMatchObject([
			{ role: "tool", toolCallId: "e1" },
			{ role: "tool", toolCallId: "e2" },
		]);
	});

	it("并行工具按完成顺序发事件，按调用顺序写入下一轮上下文", async () => {
		const firstMayFinish = deferred<void>();
		const registry = new ToolRegistry();
		registry.register({
			toolName: "read",
			description: "受测试控制完成顺序的读取",
			parametersSchema: Type.Object({ path: Type.String() }),
			executionMode: "parallel",
			readOnly: true,
			async execute({ path }) {
				if (path === "a") await firstMayFinish.promise;
				return { status: "success", sideEffectStatus: "none", content: path, details: null, error: null };
			},
		});
		const { loop, model, history, runDef, dispatch, events } = await setup(
			[
				() => reply("a1", [call("r1", "read", { path: "a" }), call("r2", "read", { path: "b" })]),
				() => reply("a2", [], "完成"),
			],
			registry,
		);
		dispatch.mockImplementation((registry, calls, context, options) =>
			executeBatch(registry, calls, context, {
				...options,
				async onEvent(event) {
					try {
						await options?.onEvent?.(event);
					} finally {
						if (event.payload.result.toolCallId === "r2") firstMayFinish.resolve();
					}
				},
			}),
		);

		const result = await loop.run(runDef);
		expect(result.stopReason).toBe("model_stop");
		await waitForRunEnd(events, result.runId);
		expect(events.flatMap((event) => (event.type === "tool_end" ? [event.payload.result.toolCallId] : []))).toEqual([
			"r2",
			"r1",
		]);
		expect(
			history
				.readEntries(runDef.sessionId)
				.flatMap((entry) => (entry.type === "tool_end" ? [entry.payload.result.toolCallId] : [])),
		).toEqual(["r1", "r2"]);
		expect(model.requests[1]?.messages.slice(-2)).toMatchObject([
			{ role: "tool", toolCallId: "r1", content: "a" },
			{ role: "tool", toolCallId: "r2", content: "b" },
		]);
	});

	it("拒绝同会话的重叠运行，结束后可以重新启动", async () => {
		const pending = deferred<ModelResponse>();
		const { loop, runDef, history, model } = await setup([() => pending.promise, () => reply("a2", [], "结束")]);
		const first = loop.run(runDef);
		await expect(loop.run({ ...runDef, prompt: "重复开始" })).rejects.toMatchObject({ code: "config_error" });
		pending.resolve(reply("a1", [], "结束"));
		const firstResult = await first;
		const secondResult = await loop.run({ ...runDef, prompt: "开始新任务" });

		expect(firstResult.runId).not.toBe(secondResult.runId);
		expect(secondResult.stopReason).toBe("model_stop");
		const { messages } = await history.readSnapshot(runDef.sessionId);
		expect(messages.flatMap((message) => (message.role === "user" ? [message.content] : []))).toEqual([
			"修复失败的测试",
			"开始新任务",
		]);
		expect(model.requests).toHaveLength(2);
	});

	it("最终回答期间到达的补充进入下一轮，结束记录等待期间拒绝新输入", async () => {
		const answering = deferred<void>();
		const releaseAnswer = deferred<ModelResponse>();
		const writingEnd = deferred<void>();
		const releaseEnd = deferred<void>();
		const { loop, runDef, history, model } = await setup([
			() => {
				answering.resolve();
				return releaseAnswer.promise;
			},
			() => reply("a2", [], "已补充"),
		]);
		const append = history.append.bind(history);
		vi.spyOn(history, "append").mockImplementation(async (entry) => {
			if (entry.type === "run_end") {
				writingEnd.resolve();
				await releaseEnd.promise;
			}
			return append(entry);
		});
		const run = loop.run(runDef);
		await answering.promise;
		const runId = loop.getRunState(runDef.sessionId)?.runId ?? "";
		expect(loop.steer(runDef.sessionId, runId, "补充检查结果")).toMatchObject({ accepted: true, runId });
		releaseAnswer.resolve(reply("a1", [], "第一次回答"));
		await writingEnd.promise;
		expect(loop.steer(runDef.sessionId, runId, "不应提交")).toMatchObject({
			accepted: false,
			runId,
			rejectReason: "run_finishing",
		});
		releaseEnd.resolve();
		expect(await run).toMatchObject({
			stopReason: "model_stop",
			finalMessageId: "a2",
			unappliedSteers: [],
		});
		expect(model.requests[1]?.messages.slice(-2)).toMatchObject([
			{ role: "assistant", content: "第一次回答" },
			{ role: "user", content: "补充检查结果" },
		]);
		const { messages } = await history.readSnapshot(runDef.sessionId);
		expect(messages.filter((message) => message.content === "补充检查结果")).toHaveLength(1);
		expect(messages.some((message) => message.content === "不应提交")).toBe(false);
		expect(loop.steer(runDef.sessionId, runId, "无活动运行")).toMatchObject({
			accepted: false,
			runId: null,
			rejectReason: "no_active_run",
		});
	});

	it("工具结果写入失败后不向模型发送未配对的历史", async () => {
		const { loop, runDef, history, model, dispatch } = await setup([() => reply("a1", [edit("e1", 1, 2)])]);
		const append = history.append.bind(history);
		vi.spyOn(history, "append").mockImplementation(async (entry) => {
			if (entry.type === "message_committed" && entry.payload.message.role === "tool") throw new Error("写入失败");
			return append(entry);
		});

		const first = await loop.run(runDef);
		expect(first).toMatchObject({
			stopReason: "persistence_error",
			toolResults: [{ toolCallId: "e1", status: "success" }],
		});
		const assistant = (await history.readSnapshot(runDef.sessionId)).messages.at(-1) as AssistantMessage;
		expect(assistant.toolCalls[0]?.toolCallId).toBe("e1");
		const second = await loop.run({ ...runDef, prompt: "继续" });
		expect(second).toMatchObject({ stopReason: "persistence_error", modelAttemptCount: 0 });
		expect(model.requests).toHaveLength(1);
		expect(dispatch).toHaveBeenCalledTimes(1);
	});

	it("模型请求跨过总时长时保持运行，返回后跳过整批工具并保留配对结果", async () => {
		const clock = new FakeClock();
		const entered = deferred<AbortSignal | undefined>();
		const response = deferred<ModelResponse>();
		const { loop, runDef, model, dispatch, history } = await setup(
			[
				(_request, { signal }) => {
					entered.resolve(signal);
					return response.promise;
				},
			],
			undefined,
			{ clock, limits: { maxTurns: 3, maxToolCalls: 2, maxDurationMs: 100 } },
		);
		const run = loop.run(runDef);
		const signal = await entered.promise;
		clock.advance(101);
		expect(signal?.aborted).toBe(false);
		expect(loop.getRunState(runDef.sessionId)?.status).toBe("running");
		response.resolve(reply("a1", [edit("e1", 1, 2)]));

		expect(await run).toMatchObject({
			stopReason: "max_duration",
			durationMs: 101,
			toolResults: [{ toolCallId: "e1", status: "not_started", startedAt: null }],
		});
		expect(dispatch).not.toHaveBeenCalled();
		expect(model.requests).toHaveLength(1);
		expect(await readFile(target, "utf8")).toBe(original);
		expect((await history.readSnapshot(runDef.sessionId)).messages.at(-1)).toMatchObject({
			role: "tool",
			toolCallId: "e1",
		});
	});

	it("主动取消触发当前模型信号，忽略迟到的完整工具回复", async () => {
		const entered = deferred<AbortSignal | undefined>();
		const response = deferred<ModelResponse>();
		const { loop, runDef, dispatch, history } = await setup([
			(_request, { signal }) => {
				entered.resolve(signal);
				return response.promise;
			},
		]);
		const run = loop.run(runDef);
		const signal = await entered.promise;
		const runId = loop.getRunState(runDef.sessionId)?.runId ?? "";
		expect(loop.cancel(runDef.sessionId, runId)).toBe(true);
		expect(signal?.aborted).toBe(true);
		expect(loop.cancel(runDef.sessionId, runId)).toBe(false);
		response.resolve(reply("late", [edit("never", 1, 2)]));

		expect(await run).toMatchObject({ stopReason: "cancelled", modelAttemptCount: 1, toolResults: [] });
		expect(dispatch).not.toHaveBeenCalled();
		expect((await history.readSnapshot(runDef.sessionId)).messages.map(({ role }) => role)).toEqual(["user"]);
	});

	it("在上下文准备时取消会传递同一信号，并保留取消原因", async () => {
		const entered = deferred<AbortSignal>();
		const { loop, runDef, prepare, model } = await setup([]);
		prepare.mockImplementationOnce(async (_snapshot, signal) => {
			entered.resolve(signal);
			await new Promise<void>((resolve) => {
				signal.addEventListener("abort", () => resolve(), { once: true });
			});
			throw signal.reason;
		});
		const run = loop.run(runDef);
		const signal = await entered.promise;
		expect(loop.cancel(runDef.sessionId, loop.getRunState(runDef.sessionId)?.runId ?? "")).toBe(true);
		expect(signal.aborted).toBe(true);
		expect(await run).toMatchObject({ stopReason: "cancelled", modelAttemptCount: 0 });
		expect(model.requests).toHaveLength(0);
	});

	it("取消发生于助手消息写入时，会为已提交调用补齐未启动结果", async () => {
		const { loop, runDef, history, dispatch } = await setup([() => reply("a1", [edit("e1", 1, 2)])]);
		const writing = deferred<void>();
		const release = deferred<void>();
		const append = history.append.bind(history);
		vi.spyOn(history, "append").mockImplementation(async (entry) => {
			if (entry.type === "message_committed" && entry.payload.message.role === "assistant") {
				writing.resolve();
				await release.promise;
			}
			return append(entry);
		});
		const run = loop.run(runDef);
		await writing.promise;
		expect(loop.cancel(runDef.sessionId, loop.getRunState(runDef.sessionId)?.runId ?? "")).toBe(true);
		release.resolve();

		expect(await run).toMatchObject({
			stopReason: "cancelled",
			toolResults: [{ toolCallId: "e1", status: "not_started", sideEffectStatus: "none" }],
		});
		expect(dispatch).not.toHaveBeenCalled();
		expect((await history.readSnapshot(runDef.sessionId)).messages.at(-1)).toMatchObject({
			role: "tool",
			toolCallId: "e1",
		});
	});

	it("工具额度按实际启动扣减，超额批次不会部分执行", async () => {
		const { loop, runDef, dispatch, history } = await setup(
			[
				() => reply("a1", [call("invalid", "edit", {})]),
				() => reply("a2", [edit("e1", 1, 2)]),
				() => reply("a3", [edit("e2", 2, 3), edit("e3", 3, 4)]),
			],
			undefined,
			{ limits: { maxTurns: 4, maxToolCalls: 2, maxDurationMs: 100 } },
		);

		const result = await loop.run(runDef);
		expect(result).toMatchObject({ stopReason: "max_tool_calls", modelAttemptCount: 3 });
		expect(result.toolResults.map(({ status }) => status)).toEqual(["error", "success", "not_started", "not_started"]);
		expect(dispatch).toHaveBeenCalledTimes(2);
		expect(await readFile(target, "utf8")).toBe("export const answer = 2;\n");
		expect((await history.readSnapshot(runDef.sessionId)).messages.slice(-2)).toMatchObject([
			{ role: "tool", toolCallId: "e2" },
			{ role: "tool", toolCallId: "e3" },
		]);
	});

	it("完成最后一轮模型要求的工具后再按轮次上限收尾", async () => {
		const { loop, runDef, model } = await setup([() => reply("a1", [edit("e1", 1, 2)])], undefined, {
			limits: { maxTurns: 1, maxToolCalls: 1, maxDurationMs: 100 },
		});
		expect(await loop.run(runDef)).toMatchObject({
			stopReason: "max_turns",
			modelAttemptCount: 1,
			toolResults: [{ toolCallId: "e1", status: "success" }],
		});
		expect(model.requests).toHaveLength(1);
	});

	it("取消后等工具清理和最终记录完成才释放会话", async () => {
		const entered = deferred<void>();
		const aborted = deferred<void>();
		const releaseTool = deferred<void>();
		const writingEnd = deferred<void>();
		const releaseEnd = deferred<void>();
		const starts: string[] = [];
		const registry = new ToolRegistry();
		registry.register({
			toolName: "bash",
			description: "可控制清理时机的工具",
			parametersSchema: Type.Object({ command: Type.String() }),
			executionMode: "sequential",
			async execute({ command }, { signal }) {
				starts.push(command);
				signal.addEventListener("abort", () => aborted.resolve(), { once: true });
				entered.resolve();
				await releaseTool.promise;
				throw new Error("工具已清理，副作用仍未知");
			},
		});
		const { loop, runDef, history } = await setup(
			[
				() => reply("a1", [call("b1", "bash", { command: "first" }), call("b2", "bash", { command: "queued" })]),
				() => reply("a2", [], "下一次运行"),
			],
			registry,
		);
		const append = history.append.bind(history);
		vi.spyOn(history, "append").mockImplementation(async (entry) => {
			if (entry.type === "run_end" && entry.payload.result.stopReason === "cancelled") {
				writingEnd.resolve();
				await releaseEnd.promise;
			}
			return append(entry);
		});
		const run = loop.run(runDef);
		await entered.promise;
		expect(loop.getRunState(runDef.sessionId)?.toolCallCount).toBe(1);
		const runId = loop.getRunState(runDef.sessionId)?.runId ?? "";
		expect(loop.cancel(runDef.sessionId, runId)).toBe(true);
		await aborted.promise;
		expect(loop.getRunState(runDef.sessionId)?.status).toBe("stopping");
		await expect(loop.run(runDef)).rejects.toMatchObject({ code: "config_error" });
		releaseTool.resolve();
		await writingEnd.promise;
		expect(loop.getRunState(runDef.sessionId)).toMatchObject({ status: "closing", turnCount: 1, toolCallCount: 1 });
		expect(loop.cancel(runDef.sessionId, runId)).toBe(false);
		await expect(loop.run(runDef)).rejects.toMatchObject({ code: "config_error" });
		releaseEnd.resolve();
		expect(await run).toMatchObject({
			stopReason: "cancelled",
			toolResults: [
				{ toolCallId: "b1", status: "unknown", sideEffectStatus: "unknown" },
				{ toolCallId: "b2", status: "not_started", sideEffectStatus: "none" },
			],
		});
		expect(starts).toEqual(["first"]);
		expect(loop.getRunState(runDef.sessionId)).toBeNull();
		const next = loop.run(runDef);
		expect(loop.cancel(runDef.sessionId, runId)).toBe(false);
		expect(await next).toMatchObject({ stopReason: "model_stop" });
	});

	it("工具副作用先被判定未知时，随后的取消不会改写停止原因", async () => {
		const registry = new ToolRegistry();
		registry.register({
			toolName: "bash",
			description: "返回未知副作用",
			parametersSchema: Type.Object({}),
			executionMode: "sequential",
			async execute() {
				throw new Error("副作用未知");
			},
		});
		const { loop, runDef, dispatch } = await setup([() => reply("a1", [call("b1", "bash", {})])], registry);
		let cancelAccepted: boolean | undefined;
		dispatch.mockImplementation((registry, calls, context, options) =>
			executeBatch(registry, calls, context, {
				...options,
				async onEvent(event) {
					if (event.payload.result.status === "unknown") {
						cancelAccepted = loop.cancel(runDef.sessionId, context.runId);
					}
					await options?.onEvent?.(event);
				},
			}),
		);
		expect(await loop.run(runDef)).toMatchObject({ stopReason: "tool_effect_unknown" });
		expect(cancelAccepted).toBe(true);
	});

	it("模型先报告超时，收尾期间的取消不会改写停止原因", async () => {
		const failure = {
			code: "timeout",
			message: "流空闲超时",
			retryable: true,
			details: { timeoutKind: "stream_idle" },
		} as const;
		let cancel = () => false;
		let accepted = false;
		const { loop, runDef } = await setup([
			(_request, { onFailure }) => {
				onFailure?.(failure);
				accepted = cancel();
				throw new ModelRequestError(failure);
			},
		]);
		cancel = () => loop.cancel(runDef.sessionId, loop.getRunState(runDef.sessionId)?.runId ?? "");
		expect(await loop.run(runDef)).toMatchObject({ stopReason: "model_error", error: failure });
		expect(accepted).toBe(true);
	});

	it("等待模型响应取消后，最终记录写入失败作为附加错误保留", async () => {
		const entered = deferred<void>();
		const { loop, runDef, history, events } = await setup([
			(_request, { signal }) =>
				new Promise<ModelResponse>((_resolve, reject) => {
					signal?.addEventListener(
						"abort",
						() =>
							reject(
								new ModelRequestError({ code: "cancelled", message: "模型已取消", retryable: false, details: null }),
							),
						{ once: true },
					);
					entered.resolve();
				}),
		]);
		const append = history.append.bind(history);
		vi.spyOn(history, "append").mockImplementation(async (entry) => {
			if (entry.type === "run_end") throw new Error("最终记录写入失败");
			return append(entry);
		});
		const run = loop.run(runDef);
		await entered.promise;
		expect(loop.cancel(runDef.sessionId, loop.getRunState(runDef.sessionId)?.runId ?? "")).toBe(true);
		const result = await run;
		expect(result).toMatchObject({
			stopReason: "cancelled",
			error: {
				code: "cancelled",
				details: { additionalErrors: [{ code: "persistence_error", message: "最终记录写入失败" }] },
			},
		});
		await waitForRunEnd(events, result.runId);
		expect(events.at(-1)).toMatchObject({ type: "run_end", payload: { result } });
		expect(loop.getRunState(runDef.sessionId)).toBeNull();
	});

	it("工具结果保存后，下一轮按接收顺序收到两条补充", async () => {
		const finishingTool = deferred<void>();
		const releaseTool = deferred<void>();
		const { loop, runDef, history, model, dispatch, events } = await setup([
			() => reply("a1", [call("r1", "read", { path: "answer.ts" })]),
			() => reply("a2", [], "已按补充要求检查"),
		]);
		dispatch.mockImplementation((registry, calls, context, options) =>
			executeBatch(registry, calls, context, {
				...options,
				hooks: {
					...options?.hooks,
					async afterToolCall() {
						finishingTool.resolve();
						await releaseTool.promise;
					},
				},
			}),
		);

		const run = loop.run(runDef);
		await finishingTool.promise;
		const runId = loop.getRunState(runDef.sessionId)?.runId ?? "";
		const first = loop.steer(runDef.sessionId, runId, "先报告失败原因");
		const second = loop.steer(runDef.sessionId, runId, "暂停修改文件");
		expect(first).toMatchObject({ accepted: true, runId });
		expect(second).toMatchObject({ accepted: true, runId });
		expect(first.steerId).not.toBe(second.steerId);
		expect((await history.readSnapshot(runDef.sessionId)).messages.map(({ role }) => role)).toEqual([
			"user",
			"assistant",
		]);
		expect(history.readEntries(runDef.sessionId).some(({ type }) => type === "steer_queued")).toBe(false);
		releaseTool.resolve();

		const result = await run;
		expect(result).toMatchObject({ stopReason: "model_stop", unappliedSteers: [] });
		expect(model.requests).toHaveLength(2);
		expect(model.requests[1]?.messages.slice(-3)).toMatchObject([
			{ role: "tool", toolCallId: "r1" },
			{ role: "user", messageId: `steer:${first.steerId}`, content: "先报告失败原因" },
			{ role: "user", messageId: `steer:${second.steerId}`, content: "暂停修改文件" },
		]);
		expect(model.requests[1]?.messages.filter(({ messageId }) => messageId === `steer:${first.steerId}`)).toHaveLength(
			1,
		);
		expect(history.readEntries(runDef.sessionId).filter(({ type }) => type === "steer_queued")).toMatchObject([
			{ payload: { steer: { steerId: first.steerId, receivedAt: startedAt } } },
			{ payload: { steer: { steerId: second.steerId, receivedAt: startedAt } } },
		]);
		await waitForRunEnd(events, result.runId);
		expect(events.filter(({ type }) => type === "steer_queued" || type === "steer_applied")).toMatchObject([
			{ type: "steer_queued", payload: { steer: { steerId: first.steerId } } },
			{ type: "steer_applied", payload: { steerId: first.steerId, messageId: `steer:${first.steerId}` } },
			{ type: "steer_queued", payload: { steer: { steerId: second.steerId } } },
			{ type: "steer_applied", payload: { steerId: second.steerId, messageId: `steer:${second.steerId}` } },
		]);
	});

	it("消费快照后到达的补充留到下一个检查点", async () => {
		const writingFirst = deferred<void>();
		const releaseFirst = deferred<void>();
		const { loop, runDef, history, model } = await setup([
			() => reply("a1", [], "回答第一条"),
			() => reply("a2", [], "回答后到补充"),
		]);
		const append = history.append.bind(history);
		vi.spyOn(history, "append").mockImplementation(async (entry) => {
			if (entry.type === "message_committed" && entry.payload.message.content === "第一条补充") {
				writingFirst.resolve();
				await releaseFirst.promise;
			}
			return append(entry);
		});
		const run = loop.run(runDef);
		const runId = loop.getRunState(runDef.sessionId)?.runId ?? "";
		expect(loop.steer(runDef.sessionId, runId, "第一条补充").accepted).toBe(true);
		await writingFirst.promise;
		expect(loop.steer(runDef.sessionId, runId, "后到补充").accepted).toBe(true);
		releaseFirst.resolve();

		expect(await run).toMatchObject({ stopReason: "model_stop", unappliedSteers: [] });
		expect(model.requests[0]?.messages.at(-1)).toMatchObject({ role: "user", content: "第一条补充" });
		expect(model.requests[0]?.messages.some(({ content }) => content === "后到补充")).toBe(false);
		expect(model.requests[1]?.messages.slice(-2)).toMatchObject([
			{ role: "assistant", content: "回答第一条" },
			{ role: "user", content: "后到补充" },
		]);
	});

	it.each(["cancelled", "model_error", "max_turns"] as const)("Run 因 %s 停止时保存未应用补充", async (reason) => {
		const answering = deferred<void>();
		const releaseAnswer = deferred<void>();
		const { loop, runDef, history, model } = await setup(
			[
				async () => {
					answering.resolve();
					await releaseAnswer.promise;
					if (reason === "model_error") {
						throw new ModelRequestError({
							code: "transport_error",
							message: "模型断流",
							retryable: false,
							details: null,
						});
					}
					return reply("a1", [], "回答");
				},
				() => reply("a2", [], "新任务回答"),
			],
			undefined,
			{ limits: { maxTurns: 1, maxToolCalls: 2, maxDurationMs: 100 } },
		);
		const run = loop.run(runDef);
		await answering.promise;
		const runId = loop.getRunState(runDef.sessionId)?.runId ?? "";
		const receipt = loop.steer(runDef.sessionId, runId, "仍未应用的补充");
		expect(receipt.accepted).toBe(true);
		if (reason === "cancelled") {
			expect(loop.cancel(runDef.sessionId, runId)).toBe(true);
			expect(loop.steer(runDef.sessionId, runId, "取消后到达")).toMatchObject({
				accepted: false,
				rejectReason: "run_stopping",
			});
		}
		releaseAnswer.resolve();
		const result = await run;
		expect(result).toMatchObject({
			stopReason: reason,
			unappliedSteers: [{ steerId: receipt.steerId, content: "仍未应用的补充" }],
		});
		expect(history.readEntries(runDef.sessionId).slice(-2)).toMatchObject([
			{ type: "steer_queued", payload: { steer: { steerId: receipt.steerId } } },
			{ type: "run_end", payload: { result } },
		]);
		expect(model.requests).toHaveLength(1);
		const next = loop.run({ ...runDef, prompt: "新任务" });
		expect(loop.steer(runDef.sessionId, runId, "旧 Run 的补充")).toMatchObject({
			accepted: false,
			rejectReason: "no_active_run",
		});
		expect(await next).toMatchObject({ stopReason: "model_stop", unappliedSteers: [] });
		expect(model.requests[1]?.messages.some(({ content }) => content === "仍未应用的补充")).toBe(false);
	});

	it.each(["steer_queued", "message_committed", "steer_applied"] as const)(
		"写入 %s 失败时按用户消息的提交边界保留补充",
		async (failingType) => {
			const { loop, runDef, history, model } = await setup([]);
			let failingSteerId = "";
			const append = history.append.bind(history);
			vi.spyOn(history, "append").mockImplementation(async (entry) => {
				if (
					(entry.type === "steer_queued" &&
						failingType === entry.type &&
						entry.payload.steer.steerId === failingSteerId) ||
					(entry.type === "message_committed" &&
						failingType === entry.type &&
						entry.payload.message.messageId === `steer:${failingSteerId}`) ||
					(entry.type === "steer_applied" && failingType === entry.type && entry.payload.steerId === failingSteerId)
				) {
					throw new Error("补充写入失败");
				}
				return append(entry);
			});
			const run = loop.run(runDef);
			const runId = loop.getRunState(runDef.sessionId)?.runId ?? "";
			const first = loop.steer(runDef.sessionId, runId, "第一条补充");
			const second = loop.steer(runDef.sessionId, runId, "第二条补充");
			failingSteerId = first.steerId;
			const result = await run;

			expect(result.stopReason).toBe("persistence_error");
			const committed = failingType === "steer_applied";
			expect(result.unappliedSteers.map(({ steerId }) => steerId)).toEqual(
				committed ? [second.steerId] : [first.steerId, second.steerId],
			);
			const { messages } = await history.readSnapshot(runDef.sessionId);
			expect(messages.filter(({ messageId }) => messageId === `steer:${first.steerId}`)).toHaveLength(
				committed ? 1 : 0,
			);
			const queued = history
				.readEntries(runDef.sessionId)
				.flatMap((entry) => (entry.type === "steer_queued" ? [entry.payload.steer.steerId] : []));
			expect(queued).toEqual(failingType === "steer_queued" ? [second.steerId] : [first.steerId, second.steerId]);
			expect(history.readEntries(runDef.sessionId).at(-1)).toMatchObject({ type: "run_end", payload: { result } });
			expect(model.requests).toHaveLength(0);
		},
	);

	it("阻塞的模型观察者不拖住工具执行、最终写入或 Run 释放", async () => {
		const observedDelta = deferred<void>();
		const releaseObserver = deferred<void>();
		const { loop, runDef, history, events } = await setup(
			[
				async ({ requestId }, { onEvent }) => {
					await onEvent?.({
						type: "model_delta",
						payload: { requestId, attemptId: "one", channel: "content", text: "读取后修改" },
					});
					return reply("a1", [edit("e1", 1, 2)]);
				},
				() => reply("a2", [], "完成"),
			],
			undefined,
			{
				observe(event) {
					if (event.type !== "model_delta") return;
					observedDelta.resolve();
					return releaseObserver.promise;
				},
			},
		);
		const run = loop.run(runDef);
		await observedDelta.promise;
		try {
			await vi.waitFor(() => expect(loop.getRunState(runDef.sessionId)).toBeNull());
			const result = await run;
			expect(result.stopReason).toBe("model_stop");
			expect(await readFile(target, "utf8")).toBe("export const answer = 2;\n");
			expect(history.readEntries(runDef.sessionId).at(-1)).toMatchObject({ type: "run_end", payload: { result } });
		} finally {
			releaseObserver.resolve();
			await run;
		}
		await waitForRunEnd(events, (await run).runId);
		expect(events.map(({ type }) => type)).toContain("tool_start");
	});

	it("tool_start 只报告校验通过的工具，观察者报错后保留退出码并继续", async () => {
		const onEventObserverError = vi.fn();
		const { loop, runDef, history, events, model } = await setup(
			[
				() => reply("a1", [call("invalid", "edit", {}), call("b1", "bash", { command: "check" })]),
				() => reply("a2", [edit("e1", 1, 42)]),
				() => reply("a3", [call("b2", "bash", { command: "check" })]),
				() => reply("a4", [], "测试通过"),
			],
			undefined,
			{
				onEventObserverError,
				observe(event) {
					if (event.type === "tool_end" && event.payload.result.toolCallId === "b1") throw new Error("渲染失败");
				},
			},
		);
		const result = await loop.run(runDef);
		await waitForRunEnd(events, result.runId);
		expect(result).toMatchObject({
			stopReason: "model_stop",
			usage: { inputTokens: 40, outputTokens: 8, totalTokens: 48, cacheHitTokens: null },
			usageIncomplete: true,
		});
		expect(events.flatMap((event) => (event.type === "tool_start" ? [event.payload.toolCallId] : []))).toEqual([
			"b1",
			"e1",
			"b2",
		]);
		expect(events.map(({ seq }) => seq)).toEqual(events.map((_event, index) => index + 1));
		expect(onEventObserverError).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ runId: result.runId, type: "tool_end" }),
		);
		expect(history.readEntries(runDef.sessionId)).toContainEqual(
			expect.objectContaining({
				type: "tool_end",
				payload: { result: expect.objectContaining({ toolCallId: "b1", details: { exitCode: 1 } }) },
			}),
		);
		expect(model.requests[1]?.messages.at(-1)).toMatchObject({ role: "tool", toolCallId: "b1" });
	});

	it.each(["model_stop", "model_error", "cancelled", "max_turns"] as const)(
		"%s 在最终历史提交后只发布一次 run_end",
		async (reason) => {
			const entered = deferred<void>();
			const release = deferred<void>();
			const { loop, runDef, history, events } = await setup(
				[
					async () => {
						entered.resolve();
						await release.promise;
						if (reason === "model_error") {
							throw new ModelRequestError({ code: "transport_error", message: "断流", retryable: true, details: null });
						}
						if (reason === "max_turns") return reply("a1", [call("r1", "read", { path: "answer.ts" })]);
						return reply("a1", [], "完成");
					},
				],
				undefined,
				{ limits: { maxTurns: 1, maxToolCalls: 1, maxDurationMs: 100 } },
			);
			const writingEnd = deferred<void>();
			const allowEnd = deferred<void>();
			const append = history.append.bind(history);
			vi.spyOn(history, "append").mockImplementation(async (entry) => {
				if (entry.type === "run_end") {
					writingEnd.resolve();
					await allowEnd.promise;
				}
				return append(entry);
			});
			const run = loop.run(runDef);
			await entered.promise;
			if (reason === "cancelled")
				expect(loop.cancel(runDef.sessionId, loop.getRunState(runDef.sessionId)?.runId ?? "")).toBe(true);
			release.resolve();
			await writingEnd.promise;
			expect(events.some(({ type }) => type === "run_end")).toBe(false);
			expect(loop.getRunState(runDef.sessionId)?.status).toBe("closing");
			allowEnd.resolve();
			const result = await run;
			await waitForRunEnd(events, result.runId);
			expect(result.stopReason).toBe(reason);
			expect(events.filter(({ type }) => type === "run_end")).toMatchObject([{ payload: { result } }]);
			expect(history.readEntries(runDef.sessionId).at(-1)).toMatchObject({ type: "run_end", payload: { result } });
		},
	);

	it("旧工具的迟到回调不会进入新 Run 的事件流", async () => {
		const secondEntered = deferred<void>();
		const releaseSecond = deferred<void>();
		const { loop, runDef, dispatch, events } = await setup([
			() => reply("a1", [edit("e1", 1, 2)]),
			() => reply("a2", [], "第一个 Run"),
			async () => {
				secondEntered.resolve();
				await releaseSecond.promise;
				return reply("a3", [], "第二个 Run");
			},
		]);
		let oldUpdate: ExecuteBatchOptions["onUpdate"];
		dispatch.mockImplementation((registry, calls, context, options) => {
			oldUpdate = options?.onUpdate;
			return executeBatch(registry, calls, context, options);
		});
		const first = await loop.run(runDef);
		await waitForRunEnd(events, first.runId);
		const next = loop.run(runDef);
		await secondEntered.promise;
		await oldUpdate?.({ type: "tool_update", payload: { toolCallId: "e1", content: "迟到更新" } });
		releaseSecond.resolve();
		const second = await next;
		await waitForRunEnd(events, second.runId);
		expect(events.some(({ type }) => type === "tool_update")).toBe(false);
		expect(events.filter(({ runId }) => runId === second.runId).map(({ seq }) => seq)).toEqual([1, 2, 3, 4]);
	});
});

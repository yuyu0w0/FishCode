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
import type { SteerMessage } from "../../src/shared/runs.ts";
import { executeBatch } from "../../src/tool-runtime/execute-batch.ts";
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
	openSteerInbox?: AgentLoopDependencies["openSteerInbox"],
	runOptions: Partial<Pick<AgentLoopDependencies, "clock" | "limits">> = {},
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
			async publish(event) {
				events.push(event);
			},
		},
		clock: new FakeClock(),
		systemPrompt,
		...(openSteerInbox ? { openSteerInbox } : {}),
		...runOptions,
	});
	return { model, loop, history, runDef, prepare, systemPrompt, events, dispatch };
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
		expect(events.some((event) => event.type === "model_delta")).toBe(true);
	});

	it("助手调用写入历史失败时不启动工具", async () => {
		const { loop, runDef, history, model, dispatch, events } = await setup([() => reply("a1", [edit("e1", 1, 2)])]);
		const append = history.append.bind(history);
		vi.spyOn(history, "append").mockImplementation(async (entry) => {
			if (entry.type === "message_committed" && entry.payload.message.role === "assistant") throw new Error("写入失败");
			return append(entry);
		});

		expect(await loop.run(runDef)).toMatchObject({
			stopReason: "persistence_error",
			error: { code: "persistence_error" },
		});
		expect(await readFile(target, "utf8")).toBe(original);
		expect(model.requests).toHaveLength(1);
		expect(dispatch).not.toHaveBeenCalled();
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

	it("最终回答期间到达的补充进入下一轮，结束记录提交前关闭接收入口", async () => {
		const pending: SteerMessage[] = [];
		let closed = false;
		const { loop, runDef, history, model } = await setup(
			[
				() => {
					pending.push({ steerId: "s1", content: "补充检查结果", receivedAt: startedAt });
					return reply("a1", [], "第一次回答");
				},
				() => reply("a2", [], "已补充"),
			],
			undefined,
			() => ({
				takePending: () => pending.splice(0),
				close() {
					closed = true;
					return pending.splice(0);
				},
			}),
		);
		const append = history.append.bind(history);
		vi.spyOn(history, "append").mockImplementation(async (entry) => {
			if (entry.type === "run_end") expect(closed).toBe(true);
			return append(entry);
		});

		expect(await loop.run(runDef)).toMatchObject({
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
		const { loop, runDef, model } = await setup([() => reply("a1", [edit("e1", 1, 2)])], undefined, undefined, {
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
		expect(events.at(-1)).toMatchObject({ type: "run_end", payload: { result } });
		expect(loop.getRunState(runDef.sessionId)).toBeNull();
	});
});

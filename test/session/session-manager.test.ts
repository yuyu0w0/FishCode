import { type FileHandle, mkdtemp, open, readFile, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgentLoop } from "../../src/agent/agent-loop.ts";
import { Compactor } from "../../src/context/compactor.ts";
import { DefaultContextManager } from "../../src/context/manager.ts";
import { JsonlStore } from "../../src/session/jsonl-store.ts";
import { SessionManager } from "../../src/session/session-manager.ts";
import type { ContextCheckpoint } from "../../src/shared/context.ts";
import type { SessionEntry } from "../../src/shared/sessions.ts";
import { executeBatch } from "../../src/tool-runtime/execute-batch.ts";
import { ToolRegistry } from "../../src/tool-runtime/registry.ts";
import { FakeClock } from "../helpers/fake-clock.ts";
import { ScriptedModel } from "../helpers/scripted-model.ts";

const timestamp = "2026-11-29T00:00:00.000Z";
const common = { sessionId: "s1", runId: "r1", schemaVersion: 1, timestamp } as const;
const first = { role: "user", messageId: "m1", createdAt: timestamp, content: "读取配置" } as const;
const answer = {
	role: "assistant",
	messageId: "m2",
	createdAt: timestamp,
	content: "读完了",
	reasoningContent: "保留原文",
	toolCalls: [],
} as const;
let root: string;
let store: JsonlStore;
let history: SessionManager;
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "fish-history-"));
	store = new JsonlStore(root);
	await store.create({
		sessionId: "s1",
		schemaVersion: 1,
		workspaceRoot: "/project",
		createdAt: timestamp,
		updatedAt: timestamp,
	});
	history = new SessionManager(store);
});
afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

function checkpoint(historyVersion: number): ContextCheckpoint {
	return {
		checkpointId: "cp1",
		historyVersion,
		coveredThroughMessageId: "m1",
		summary: "用户要求读取配置",
		createdAt: timestamp,
	};
}

it("一批工具消息各占一行，共用一次刷新；整批校验失败时不会留下前缀", async () => {
	const entries: SessionEntry[] = ["c1", "c2"].map((toolCallId) => ({
		...common,
		entryId: toolCallId,
		type: "message_committed",
		payload: {
			message: { role: "tool", messageId: `m-${toolCallId}`, toolCallId, content: toolCallId, createdAt: timestamp },
			execution: {
				toolName: "read",
				status: "success",
				sideEffectStatus: "none",
				details: null,
				error: null,
				startedAt: timestamp,
			},
		},
	}));
	const probe = await open(join(root, "sessions", "s1.jsonl"), "r");
	const prototype: FileHandle = Object.getPrototypeOf(probe);
	await probe.close();
	const sync = vi.spyOn(prototype, "sync");
	const [first] = entries;
	if (!first) throw new Error("测试数据缺少第一条结果");
	await expect(history.appendBatch([first, first])).rejects.toThrow();
	expect(sync).not.toHaveBeenCalled();
	expect(await store.readEntries("s1")).toHaveLength(1);
	expect(await history.appendBatch(entries)).toBe(3);
	expect(sync).toHaveBeenCalledTimes(1);
	expect((await new JsonlStore(root).readEntries("s1")).slice(1)).toEqual(entries);
});

it("重新打开后恢复完整消息、最新检查点和版本；运行状态留在原始日志", async () => {
	const version = await history.append({
		...common,
		entryId: "e1",
		type: "message_committed",
		payload: { message: first },
	});
	await history.commitCheckpoint("s1", checkpoint(version));
	await history.append({
		...common,
		entryId: "e2",
		type: "steer_queued",
		payload: { steer: { steerId: "s", content: "未应用指令", receivedAt: timestamp } },
	});
	const end = await history.append({
		...common,
		entryId: "e3",
		type: "message_committed",
		payload: { message: answer },
	});
	const current = { ...checkpoint(end), checkpointId: "cp2", summary: "更新摘要" };
	await history.commitCheckpoint("s1", current);
	const reopened = new SessionManager(new JsonlStore(root));
	expect(await reopened.readSnapshot("s1")).toEqual({
		sessionId: "s1",
		historyVersion: end + 1,
		messages: [first, answer],
		checkpoint: current,
	});
	expect((await store.readEntries("s1")).map((e) => e.type)).toEqual([
		"session_metadata",
		"message_committed",
		"context_checkpoint",
		"steer_queued",
		"message_committed",
		"context_checkpoint",
	]);
});

it("同一文件有多个写入者时过期摘要无法覆盖当前检查点", async () => {
	const base = await history.append({
		...common,
		entryId: "e1",
		type: "message_committed",
		payload: { message: first },
	});
	const other = new SessionManager(new JsonlStore(root));
	const results = await Promise.allSettled([
		history.commitCheckpoint("s1", checkpoint(base)),
		other.commitCheckpoint("s1", { ...checkpoint(base), checkpointId: "stale" }),
	]);
	expect(results.map((result) => result.status)).toEqual(["fulfilled", "rejected"]);
	expect((await other.readSnapshot("s1")).checkpoint?.checkpointId).toBe("cp1");
});

it("直接追加检查点也受版本校验；追加失败不会推进历史", async () => {
	const before = await history.readSnapshot("s1");
	const invalid: SessionEntry = {
		...common,
		entryId: "e0",
		type: "context_checkpoint",
		payload: { checkpoint: checkpoint(0) },
	};
	await expect(history.append(invalid)).rejects.toThrow();
	expect(await history.readSnapshot("s1")).toEqual(before);
});

it("拒绝覆盖到不存在的消息，保留上一次成功的摘要", async () => {
	const version = await history.append({
		...common,
		entryId: "e1",
		type: "message_committed",
		payload: { message: first },
	});
	await history.commitCheckpoint("s1", checkpoint(version));
	const before = await history.readSnapshot("s1");
	await expect(
		history.commitCheckpoint("s1", { ...checkpoint(before.historyVersion), coveredThroughMessageId: "missing" }),
	).rejects.toThrow();
	expect(await history.readSnapshot("s1")).toEqual(before);
});

it.each([false, true])("真实 AgentLoop 只保存已提交的响应，响应提交失败=%s", async (fail) => {
	const file = join(root, "sessions", "s1.jsonl");
	const model = new ScriptedModel([
		async (request, options) => {
			await options.onEvent?.({
				type: "model_delta",
				payload: { requestId: request.requestId, attemptId: "attempt", channel: "content", text: "界面中的半句话" },
			});
			if (fail) await rename(file, `${file}.saved`);
			return {
				message: fail
					? { ...answer, content: null, toolCalls: [{ toolCallId: "c1", toolName: "edit", argumentsJson: "{}" }] }
					: answer,
				finishReason: fail ? "tool_calls" : "stop",
				usage: {
					inputTokens: null,
					outputTokens: null,
					totalTokens: null,
					cacheHitTokens: null,
					cacheMissTokens: null,
				},
				usageIncomplete: true,
			};
		},
	]);
	const dispatch = vi.fn(executeBatch);
	const options = { contextWindow: 8192, contextSafetyMarginTokens: 0 };
	const loop = new AgentLoop({
		history,
		model,
		registry: new ToolRegistry(),
		executeBatch: dispatch,
		clock: new FakeClock(),
		systemPrompt: "系统",
		events: { publish: async () => {} },
		context: new DefaultContextManager(options),
		compactor: new Compactor(model, options),
		modelOptions: { maxOutputTokens: 512 },
	});
	const result = await loop.run({ sessionId: "s1", workspaceRoot: root, prompt: "提问" });
	expect(result.stopReason).toBe(fail ? "persistence_error" : "model_stop");
	expect(model.requests).toHaveLength(1);
	expect(dispatch).not.toHaveBeenCalled();
	const bytes = await readFile(fail ? `${file}.saved` : file, "utf8");
	expect(bytes).not.toContain("界面中的半句话");
	if (fail) {
		expect(bytes).not.toContain('"toolCallId":"c1"');
	} else {
		expect((await new SessionManager(new JsonlStore(root)).readSnapshot("s1")).messages).toMatchObject([
			{ role: "user", content: "提问" },
			answer,
		]);
		expect((await store.readEntries("s1")).at(-1)).toMatchObject({ type: "run_end", payload: { result } });
	}
});

it.each([false, true])("并行结果按调用 ID 恢复，整批提交失败=%s", async (fail) => {
	const path = join(root, "sessions", "s1.jsonl");
	const toolCalls = ["A", "B"].map((toolCallId) => ({
		toolCallId,
		toolName: "read",
		argumentsJson: JSON.stringify({ name: toolCallId }),
	}));
	const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2, cacheHitTokens: null, cacheMissTokens: null };
	const model = new ScriptedModel([
		() => ({
			message: { ...answer, messageId: "calls", content: null, toolCalls },
			finishReason: "tool_calls",
			usage,
			usageIncomplete: false,
		}),
		() => ({ message: answer, finishReason: "stop", usage, usageIncomplete: false }),
	]);
	let releaseFirst = () => {};
	const firstMayEnd = new Promise<void>((resolve) => {
		releaseFirst = resolve;
	});
	const registry = new ToolRegistry();
	registry.register({
		toolName: "read",
		description: "读取测试数据",
		readOnly: true,
		executionMode: "parallel",
		parametersSchema: Type.Object({ name: Type.String() }),
		async execute({ name }) {
			if (name === "A") await firstMayEnd;
			return { status: "success", sideEffectStatus: "none", content: name, details: { name }, error: null };
		},
	});
	const events: string[] = [];
	const options = { contextWindow: 8192, contextSafetyMarginTokens: 0 };
	const loop = new AgentLoop({
		history,
		model,
		registry,
		clock: new FakeClock(),
		systemPrompt: "系统",
		events: { publish: async () => {} },
		context: new DefaultContextManager(options),
		compactor: new Compactor(model, options),
		modelOptions: { maxOutputTokens: 512 },
		executeBatch: (registry, calls, context, callbacks) =>
			executeBatch(registry, calls, context, {
				...callbacks,
				async onEvent(event) {
					events.push(event.payload.result.toolCallId);
					await callbacks?.onEvent?.(event);
					if (event.payload.result.toolCallId === "B") {
						try {
							const before = await new SessionManager(new JsonlStore(root)).readSnapshot("s1");
							expect(before.messages).toMatchObject([{ role: "user" }, { role: "assistant", toolCalls }]);
							if (fail) await rename(path, `${path}.saved`);
						} finally {
							releaseFirst();
						}
					}
				},
			}),
	});
	const result = await loop.run({ sessionId: "s1", workspaceRoot: root, prompt: "读取两项" });
	expect(events).toEqual(["B", "A"]);
	expect(result.stopReason).toBe(fail ? "persistence_error" : "model_stop");
	expect(result.toolResults.map((tool) => tool.toolCallId)).toEqual(["A", "B"]);
	expect(model.requests).toHaveLength(fail ? 1 : 2);
	if (fail) {
		expect(await readFile(`${path}.saved`, "utf8")).not.toContain('"role":"tool"');
	} else {
		const rows = await new JsonlStore(root).readEntries("s1");
		expect(rows.filter((row) => row.type === "message_committed" && row.payload.message.role === "tool")).toMatchObject(
			["A", "B"].map((name) => ({
				payload: { message: { toolCallId: name, content: name }, execution: { details: { name } } },
			})),
		);
		expect(model.requests[1]?.messages.slice(-2)).toMatchObject([
			{ role: "tool", toolCallId: "A" },
			{ role: "tool", toolCallId: "B" },
		]);
	}
});

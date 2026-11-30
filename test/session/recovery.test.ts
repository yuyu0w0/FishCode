import { execFile } from "node:child_process";
import { appendFile, mkdtemp, open, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgentLoop } from "../../src/agent/agent-loop.ts";
import { Compactor } from "../../src/context/compactor.ts";
import { DefaultContextManager } from "../../src/context/manager.ts";
import { JsonlStore } from "../../src/session/jsonl-store.ts";
import { SessionManager } from "../../src/session/session-manager.ts";
import type { AgentEvent } from "../../src/shared/events.ts";
import type { SessionEntry } from "../../src/shared/sessions.ts";
import { executeBatch } from "../../src/tool-runtime/execute-batch.ts";
import { ToolRegistry } from "../../src/tool-runtime/registry.ts";
import { FakeClock } from "../helpers/fake-clock.ts";
import { ScriptedModel } from "../helpers/scripted-model.ts";

const timestamp = "2026-11-29T00:00:00.000Z";
const common = { sessionId: "s", runId: "old", timestamp, schemaVersion: 1 } as const;
const start = {
	...common,
	entryId: "start",
	type: "run_start",
	payload: { limits: { maxTurns: 2, maxToolCalls: 2, maxDurationMs: 100 } },
} as const;
const end = {
	...common,
	entryId: "end",
	type: "run_end",
	payload: {
		result: {
			runId: "old",
			sessionId: "s",
			stopReason: "cancelled",
			modelFinishReason: null,
			finalMessageId: null,
			usage: { inputTokens: null, outputTokens: null, totalTokens: null, cacheHitTokens: null, cacheMissTokens: null },
			usageIncomplete: true,
			modelAttemptCount: 0,
			toolResults: [],
			unappliedSteers: [],
			error: null,
			startedAt: timestamp,
			finishedAt: timestamp,
			durationMs: 0,
		},
	},
} as const satisfies SessionEntry;
const assistant: SessionEntry = {
	...common,
	type: "message_committed",
	entryId: "assistant",
	payload: {
		message: {
			role: "assistant",
			messageId: "m1",
			createdAt: timestamp,
			content: null,
			reasoningContent: "原始思考",
			toolCalls: ["read", "edit", "write"].map((toolName) => ({
				toolName,
				toolCallId: toolName,
				argumentsJson: '{"path":"README.md"}',
			})),
		},
	},
};
const completed: SessionEntry = {
	...common,
	type: "message_committed",
	entryId: "result",
	payload: {
		message: {
			role: "tool",
			messageId: "r1",
			toolCallId: "read",
			content: "读取成功",
			createdAt: timestamp,
		},
	},
};
let root: string;
let path: string;
let store: JsonlStore;
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "fish-recovery-"));
	store = new JsonlStore(root);
	await store.create({
		sessionId: "s",
		schemaVersion: 1,
		workspaceRoot: root,
		createdAt: timestamp,
		updatedAt: timestamp,
	});
	path = join(root, "sessions", "s.jsonl");
});
afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

it("恢复未应用补充的原顺序，区分已结束和中断的 Run", async () => {
	const steers = ["已应用", "仅提交用户消息", "先等待", "后等待", "仅在收尾记录出现"].map((content, index) => ({
		steerId: String(index),
		content,
		receivedAt: timestamp,
	}));
	await store.append(start);
	for (const steer of steers.slice(0, 4))
		await store.append({ ...common, entryId: `queue-${steer.steerId}`, type: "steer_queued", payload: { steer } });
	for (const steer of steers.slice(0, 2))
		await store.append({
			...common,
			entryId: `msg-${steer.steerId}`,
			type: "message_committed",
			payload: {
				message: { role: "user", messageId: `steer:${steer.steerId}`, content: steer.content, createdAt: timestamp },
			},
		});
	await store.append({
		...common,
		entryId: "applied",
		type: "steer_applied",
		payload: { steerId: "0", messageId: "steer:0" },
	});
	await store.append({ ...end, payload: { result: { ...end.payload.result, unappliedSteers: steers.slice(2) } } });
	await store.append({ ...start, entryId: "new-start", runId: "interrupted" });
	const history = new SessionManager(new JsonlStore(root));
	const expected = {
		unappliedSteers: steers.slice(2).map((steer) => ({ ...steer, runId: "old" })),
		interruptedRunIds: ["interrupted"],
	};
	expect(await history.recover("s")).toMatchObject(expected);
	expect(await history.recover("s")).toMatchObject(expected);
	expect((await history.readSnapshot("s")).messages.map((m) => m.content)).toEqual(["已应用", "仅提交用户消息"]);
});

it.each(["孤立结束", "重复开始", "重复结束", "Run ID 不符", "会话 ID 不符"])("拒绝 Run 配对错误：%s", async (kind) => {
	if (kind !== "孤立结束") await store.append(start);
	if (kind === "重复结束") await store.append({ ...end, entryId: "earlier-end" });
	await store.append(
		kind === "重复开始"
			? { ...start, entryId: "another-start" }
			: {
					...end,
					payload: {
						result: {
							...end.payload.result,
							runId: kind === "Run ID 不符" ? "other" : "old",
							sessionId: kind === "会话 ID 不符" ? "other" : "s",
						},
					},
				},
	);
	await expect(store.recover("s")).rejects.toThrow(/Run/);
});

it("半行按字节完整备份，支持中文断在字符中间，并能从新行续写", async () => {
	const prefix = await readFile(path);
	const bytes = Buffer.concat([prefix, Buffer.from('{"截断":"'), Buffer.from([0xe4, 0xb8])]);
	await writeFile(path, bytes);
	const other = new JsonlStore(root);
	await Promise.all([store.readEntries("s"), other.readEntries("s")]);
	const backups = (await readdir(join(root, "sessions"))).filter((name) => name.endsWith(".bak"));
	expect(backups).toHaveLength(1);
	expect(await readFile(join(root, "sessions", backups[0] ?? ""))).toEqual(bytes);
	expect(await readFile(path)).toEqual(prefix);
	await other.append(assistant);
	expect(await new JsonlStore(root).readEntries("s")).toMatchObject([{ type: "session_metadata" }, assistant]);
});

it("备份刷新失败保留原件", async () => {
	await appendFile(path, '{"半行"');
	const original = await readFile(path);
	const probe = await open(path, "r");
	const prototype: typeof probe = Object.getPrototypeOf(probe);
	await probe.close();
	vi.spyOn(prototype, "sync").mockRejectedValueOnce(new Error("备份刷新失败"));
	await expect(store.readEntries("s")).rejects.toThrow("备份刷新失败");
	expect(await readFile(path)).toEqual(original);
});

it("后来的独立进程能查到最新备份和历次截断位置", async () => {
	const prefix = await readFile(path);
	const records = [];
	for (const tail of ['{"第一条"', '{"第二条"']) {
		await appendFile(path, tail);
		const report = await store.recover("s");
		records.push({
			backupFile: basename(report.backupPath ?? ""),
			originalBytes: prefix.length + Buffer.byteLength(tail),
			retainedBytes: prefix.length,
			completeLines: 1,
		});
	}
	const moduleUrl = new URL("../../src/session/jsonl-store.ts", import.meta.url).href;
	const probe = join(root, "inspect.mjs");
	await writeFile(
		probe,
		`import { JsonlStore } from ${JSON.stringify(moduleUrl)}; console.log(JSON.stringify(await new JsonlStore(process.argv[2]).recover("s")));`,
	);
	const { stdout } = await promisify(execFile)(process.execPath, [probe, root]);
	const result: unknown = JSON.parse(stdout);
	expect(result).toMatchObject({ backupPath: join(root, "sessions", records[1]?.backupFile ?? "") });
	const diagnostics: unknown = JSON.parse(await readFile(`${path}.recovery.json`, "utf8"));
	expect(diagnostics).toMatchObject({ sessionId: "s", backups: records });
	expect(await readFile(path)).toEqual(prefix);
});

it("无法保留原有备份诊断时不截断活动日志", async () => {
	await appendFile(path, '{"残片"');
	const before = await readFile(path);
	const sidecar = `${path}.recovery.json`;
	await writeFile(sidecar, "诊断文件已损坏");
	await expect(store.recover("s")).rejects.toThrow();
	expect(await readFile(path)).toEqual(before);
	expect(await readFile(sidecar, "utf8")).toBe("诊断文件已损坏");
});

it("checkpoint 写到一半时用上一份完整摘要和后续原文重建模型上下文", async () => {
	const history = new SessionManager(store);
	const oldMessage = {
		role: "assistant",
		messageId: "old-answer",
		createdAt: timestamp,
		content: "旧回复",
		reasoningContent: null,
		toolCalls: [],
	} as const;
	const version = await history.append({
		...common,
		entryId: "old-answer",
		type: "message_committed",
		payload: { message: oldMessage },
	});
	const checkpoint = {
		checkpointId: "good",
		createdAt: timestamp,
		coveredThroughMessageId: "old-answer",
		historyVersion: version,
		summary: "完整摘要",
	};
	await history.commitCheckpoint("s", checkpoint);
	const recent = { role: "user", messageId: "recent", createdAt: timestamp, content: "后续原文" } as const;
	const latest = await history.append({
		...common,
		entryId: "recent",
		type: "message_committed",
		payload: { message: recent },
	});
	const draft = JSON.stringify({
		...common,
		entryId: "draft",
		type: "context_checkpoint",
		payload: {
			checkpoint: {
				...checkpoint,
				checkpointId: "draft",
				historyVersion: latest,
				coveredThroughMessageId: "recent",
				summary: "半成品摘要",
			},
		},
	});
	await appendFile(path, draft.slice(0, -3));
	const reopened = new SessionManager(new JsonlStore(root));
	await reopened.recover("s");
	const snapshot = await reopened.readSnapshot("s");
	expect(snapshot).toMatchObject({ historyVersion: latest, checkpoint, messages: [oldMessage, recent] });
	const system = { role: "system", messageId: "system", createdAt: timestamp, content: "系统" } as const;
	const context = await new DefaultContextManager({ contextWindow: 8192 }).prepare(
		{ ...snapshot, messages: [system, ...snapshot.messages] },
		{ tools: [], maxOutputTokens: 100 },
		new AbortController().signal,
	);
	expect(context.messages).toMatchObject([
		system,
		{ messageId: "summary:good", content: expect.stringContaining("完整摘要") },
		recent,
	]);
});

it("直接续写同样隔离半行，不把旧文件位置当作新行起点", async () => {
	const prefix = await readFile(path);
	await appendFile(path, '{"没有结束"');
	await store.append(assistant);
	expect(await readFile(path, "utf8")).toBe(`${prefix.toString("utf8")}${JSON.stringify(assistant)}\n`);
	const report = await store.recover("s");
	expect(report.backupPath).toBeTruthy();
	expect(await readFile(report.backupPath ?? "", "utf8")).toBe(`${prefix.toString("utf8")}{"没有结束"`);
});

it("重复恢复只补缺失的调用，已写入的文件保持原状", async () => {
	await writeFile(join(root, "README.md"), "已改好");
	await store.appendBatch([assistant, completed]);
	const original = await readFile(path);
	const history = new SessionManager(store);
	const concurrent = new SessionManager(new JsonlStore(root));
	await Promise.all([history.recover("s"), concurrent.recover("s")]);
	const entries = await store.readEntries("s");
	expect(entries.slice(1, 3)).toEqual([assistant, completed]);
	expect(entries.slice(3)).toMatchObject(
		["edit", "write"].map((toolName) => ({
			runId: "old",
			type: "message_committed",
			payload: {
				execution: { status: "unknown", sideEffectStatus: "unknown", toolName },
				message: {
					role: "tool",
					toolCallId: toolName,
					content: expect.stringMatching(/^先读取当前文件确认状态.*执行结果未知，需核查副作用/),
				},
			},
		})),
	);
	expect((await readFile(path)).subarray(0, original.length)).toEqual(original);
	const restored = await readFile(path);
	await new SessionManager(new JsonlStore(root)).recover("s");
	expect(await readFile(path)).toEqual(restored);
	expect(await readFile(join(root, "README.md"), "utf8")).toBe("已改好");
});

it.each(["正常", "错误关联", "未知版本", "待续接"])("Run 开始前检查会话：%s", async (scenario) => {
	if (scenario === "未知版本") {
		await appendFile(path, `${JSON.stringify({ ...assistant, schemaVersion: 2 })}\n`);
	} else if (scenario === "待续接") {
		await store.append(start);
		await store.append({
			...common,
			entryId: "queued",
			type: "steer_queued",
			payload: { steer: { steerId: "pending", content: "旧任务的补充", receivedAt: timestamp } },
		});
	} else {
		await store.append(assistant);
	}
	if (scenario === "错误关联")
		await store.append({
			...completed,
			payload: {
				message: { role: "tool", messageId: "bad", toolCallId: "foreign", content: "冲突", createdAt: timestamp },
			},
		});
	const original = await readFile(path);
	const model = new ScriptedModel([
		() => ({
			message: {
				role: "assistant",
				messageId: "done",
				content: "请核查",
				reasoningContent: null,
				toolCalls: [],
				createdAt: timestamp,
			},
			finishReason: "stop",
			usage: { inputTokens: null, outputTokens: null, totalTokens: null, cacheHitTokens: null, cacheMissTokens: null },
			usageIncomplete: true,
		}),
	]);
	const options = { contextWindow: 8192, contextSafetyMarginTokens: 0 };
	const dispatch = vi.fn(executeBatch);
	const events: AgentEvent[] = [];
	const loop = new AgentLoop({
		model,
		history: new SessionManager(store),
		events: {
			publish: async (event) => {
				events.push(event);
			},
		},
		registry: new ToolRegistry(),
		executeBatch: dispatch,
		clock: new FakeClock(),
		context: new DefaultContextManager(options),
		compactor: new Compactor(model, options),
		modelOptions: { maxOutputTokens: 100 },
		systemPrompt: "系统",
	});
	const run = await loop.run({ sessionId: "s", workspaceRoot: root, prompt: "上次做了什么？" });
	const blocked = scenario === "未知版本" || scenario === "错误关联";
	expect(run.stopReason).toBe(blocked ? "persistence_error" : "model_stop");
	expect(dispatch).not.toHaveBeenCalled();
	if (blocked) {
		if (scenario === "未知版本") expect(run.error?.message).toContain("不支持的 schemaVersion: 2");
		expect(model.requests).toHaveLength(0);
		expect(events).toHaveLength(0);
		expect(await readFile(path)).toEqual(original);
	} else if (scenario === "待续接") {
		expect(events.slice(0, 2)).toMatchObject([
			{
				type: "session_recovery",
				payload: { interruptedRunIds: ["old"], unappliedSteers: [{ runId: "old", steerId: "pending" }] },
			},
			{ type: "run_start" },
		]);
		expect(model.requests[0]?.messages.map((message) => message.role)).toEqual(["system", "user"]);
		expect(model.requests[0]?.messages.at(-1)?.content).toBe("上次做了什么？");
	} else {
		expect(events.slice(0, 2)).toMatchObject([
			{ type: "session_recovery", payload: { hints: ["先读取当前文件确认状态", "执行结果未知，需核查副作用"] } },
			{ type: "run_start" },
		]);
		expect(model.requests[0]?.messages.filter((m) => m.role === "tool").map((m) => m.toolCallId)).toEqual([
			"read",
			"edit",
			"write",
		]);
		expect((await store.readEntries("s")).map((e) => e.type).slice(2, 6)).toEqual([
			"message_committed",
			"message_committed",
			"message_committed",
			"run_start",
		]);
	}
});

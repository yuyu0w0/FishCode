import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runCli } from "../../src/cli/main.ts";
import { resolveBash } from "../../src/platform/process-runner.ts";
import { JsonlStore } from "../../src/session/jsonl-store.ts";
import type { SessionEntry } from "../../src/shared/sessions.ts";
import { ScriptedModel } from "../helpers/scripted-model.ts";

let root: string;
let state: string;
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "fish-cli-"));
	state = join(root, "state");
});
afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});
const timestamp = "2026-11-30T08:00:00.000Z";
const answer = {
	message: {
		role: "assistant",
		messageId: "answer",
		createdAt: timestamp,
		content: "完成",
		reasoningContent: null,
		toolCalls: [],
	},
	finishReason: "stop",
	usage: { inputTokens: null, outputTokens: null, totalTokens: null, cacheHitTokens: null, cacheMissTokens: null },
	usageIncomplete: true,
} as const;

function launch(argv: readonly string[], model: ScriptedModel, env: NodeJS.ProcessEnv = {}) {
	const input = new PassThrough();
	let output = "";
	const signals = {
		handler: () => {},
		on(_event: "SIGINT", handler: () => void) {
			this.handler = handler;
		},
		off() {
			this.handler = () => {};
		},
	};
	const result = runCli(argv, {
		cwd: root,
		env: {
			...process.env,
			FISHCODE_HOME: state,
			DEEPSEEK_CONTEXT_WINDOW: "32000",
			DEEPSEEK_API_KEY: "offline-key",
			DEEPSEEK_THINKING: "disabled",
			...env,
		},
		input,
		write: (text) => {
			output += text;
		},
		writeError: (text) => {
			output += text;
		},
		signals,
		model,
		terminal: false,
	});
	return { input, result, output: () => output, interrupt: () => signals.handler() };
}

it("启动参数组装工作区、AGENTS.md、工具及会话", async () => {
	await writeFile(join(root, "AGENTS.md"), "首轮必须完整收到这条规则。\r\n");
	const model = new ScriptedModel([() => answer]);
	const cli = launch(["--workspace", root, "--prompt", "测试单条任务"], model);
	expect(await cli.result).toBe(0);
	expect(model.requests[0]?.messages[0]?.content).toContain("首轮必须完整收到这条规则。\r\n");
	expect(model.requests[0]?.tools?.map((tool) => tool.toolName)).toEqual(["read", "bash", "edit", "write"]);
	expect(cli.output()).toContain("model_stop");
});

it("无效启动参数返回 2 并拒绝请求模型", async () => {
	const model = new ScriptedModel([]);
	const cli = launch(["--other"], model);
	expect(await cli.result).toBe(2);
	expect(model.requests).toHaveLength(0);
});

it("从 package.json 注册的入口启动，用本机 SSE 验证真实 DeepSeek 客户端与终端输出", async () => {
	const sessionId = "offline-sse";
	const store = await seed(sessionId);
	const manifest: unknown = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8"));
	expect(manifest).toMatchObject({ bin: { FishCode: "src/cli/main.ts" } });
	const requests: unknown[] = [];
	const server = createServer(async (request, response) => {
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(Buffer.from(chunk));
		requests.push({ path: request.url, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
		response.writeHead(200, { "content-type": "text/event-stream" });
		const delta = {
			id: "local-sse",
			object: "chat.completion.chunk",
			created: 1793232000,
			model: "deepseek-flash",
			choices: [{ index: 0, delta: { content: "真实入口离线通过" }, finish_reason: "stop" }],
		};
		response.end(`data: ${JSON.stringify(delta)}\n\ndata: [DONE]\n\n`);
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	try {
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("没有可用的本地端口");
		const entry = fileURLToPath(new URL("../../src/cli/main.ts", import.meta.url));
		const { stdout, stderr } = await promisify(execFile)(
			process.execPath,
			[entry, "--workspace", root, "--session", sessionId, "--prompt", "命令行任务"],
			{
				cwd: tmpdir(),
				timeout: 7000,
				env: {
					...process.env,
					FISHCODE_HOME: state,
					DEEPSEEK_API_KEY: "offline-key",
					DEEPSEEK_CONTEXT_WINDOW: "32000",
					DEEPSEEK_THINKING: "disabled",
					DEEPSEEK_BASE_URL: `http://127.0.0.1:${address.port}`,
				},
			},
		);
		expect(stderr).toBe("");
		expect(stdout).toContain("真实入口离线通过");
		expect(stdout).toContain("model_stop");
		expect(requests).toMatchObject([
			{ path: "/chat/completions", body: { messages: [{ role: "system" }, { role: "user", content: "命令行任务" }] } },
		]);
		expect((await store.readEntries(sessionId)).at(-1)?.type).toBe("run_end");
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
}, 10000);

it("流式输出期间的输入进入当前任务，/exit 保存后退出", async () => {
	const target = new ScriptedModel([
		async (request, options) => {
			await options.onEvent?.({
				type: "model_delta",
				payload: { requestId: request.requestId, attemptId: "a", channel: "content", text: "正在回答" },
			});
			await options.onEvent?.({
				type: "model_delta",
				payload: { requestId: request.requestId, attemptId: "a", channel: "reasoningContent", text: "隐藏推理" },
			});
			await vi.waitFor(() => expect(cli.output()).toContain("补充已接收"));
			return answer;
		},
		() => ({ ...answer, message: { ...answer.message, messageId: "final" } }),
	]);
	const cli = launch([], target);
	cli.input.write("开始\n");
	await vi.waitFor(() => expect(cli.output()).toContain("正在回答"));
	cli.input.write("只改测试\n");
	await vi.waitFor(() => expect(cli.output()).toContain("model_stop"));
	cli.input.write("/exit\n");
	expect(await cli.result).toBe(0);
	expect(cli.output()).not.toContain("隐藏推理");
	expect(target.requests[1]?.messages.at(-1)?.content).toBe("只改测试");
	const store = new JsonlStore(state);
	const sessions = await store.listSessions(root);
	const entries = await store.readEntries(sessions[0]?.sessionId ?? "");
	expect(entries.filter((entry) => entry.type === "run_start")).toHaveLength(1);
	expect(entries.at(-1)?.type).toBe("run_end");
});

const limits = { maxTurns: 30, maxToolCalls: 100, maxDurationMs: 600000 };
async function seed(sessionId: string, entries: readonly SessionEntry[] = [], workspaceRoot = root) {
	const store = new JsonlStore(state);
	await store.create({
		schemaVersion: 1,
		sessionId,
		workspaceRoot: await realpath(workspaceRoot),
		createdAt: timestamp,
		updatedAt: timestamp,
	});
	if (entries.length) await store.appendBatch(entries);
	return store;
}

it("项目规则超预算时明确报错，模型调用为零", async () => {
	await writeFile(join(root, "AGENTS.md"), "完整项目规则".repeat(12000));
	const model = new ScriptedModel([]);
	const cli = launch(["--prompt", "测试"], model);
	expect(await cli.result).toBe(2);
	expect(cli.output()).toMatch(/预算/);
	expect(model.requests).toHaveLength(0);
});

it.each(["--workspace", "--session", "--prompt"])("参数 %s 缺值时退出 2", async (flag) => {
	expect(await launch([flag], new ScriptedModel([])).result).toBe(2);
});

it("普通失败返回 1，工具次数耗尽返回 3", async () => {
	expect(await launch(["--prompt", "失败"], new ScriptedModel([])).result).toBe(1);
	await writeFile(join(state, "settings.json"), JSON.stringify({ run: { maxToolCalls: 0 } }));
	const limited = new ScriptedModel([
		() => ({
			...answer,
			finishReason: "tool_calls",
			message: { ...answer.message, toolCalls: [{ toolCallId: "r", toolName: "read", argumentsJson: '{"path":"a"}' }] },
		}),
	]);
	const cli = launch(["--prompt", "测试限制"], limited);
	expect(await cli.result).toBe(3);
	expect(cli.output()).toContain("max_tool_calls");
});

it("空闲 Ctrl+C 退出，且未调用模型", async () => {
	const model = new ScriptedModel([]);
	const cli = launch([], model);
	await vi.waitFor(() => expect(cli.output()).toContain("已创建会话"));
	cli.interrupt();
	expect(await cli.result).toBe(0);
	expect(model.requests).toHaveLength(0);
});

it("收尾中的新输入保留为草稿，恢复空闲后可重发", async () => {
	let unblock = () => {};
	const saveEnd = new Promise<void>((resolve) => {
		unblock = resolve;
	});
	const append = JsonlStore.prototype.appendCommitted;
	let blocked = false;
	vi.spyOn(JsonlStore.prototype, "appendCommitted").mockImplementation(async function (this: JsonlStore, entry) {
		if (entry.type === "run_end" && !blocked) {
			blocked = true;
			await saveEnd;
		}
		return append.call(this, entry);
	});
	const model = new ScriptedModel([
		() => answer,
		() => ({ ...answer, message: { ...answer.message, messageId: "second" } }),
	]);
	const cli = launch([], model);
	cli.input.write("第一件事\n");
	try {
		await vi.waitFor(() => expect(blocked).toBe(true));
		cli.input.write("保留这句话\n");
		await vi.waitFor(() => expect(cli.output()).toContain("输入未提交，已保留为草稿"));
		expect(model.requests).toHaveLength(1);
	} finally {
		unblock();
	}
	await vi.waitFor(() => expect(cli.output()).toContain("有 1 条未提交草稿"));
	cli.input.write("保留这句话\n");
	await vi.waitFor(() => expect(model.requests).toHaveLength(2));
	await vi.waitFor(() => expect(cli.output().match(/model_stop/g)).toHaveLength(2));
	cli.input.write("/exit\n");
	expect(await cli.result).toBe(0);
	expect(model.requests[1]?.messages.filter((message) => message.content === "保留这句话")).toHaveLength(1);
	expect(cli.output().match(/有 1 条未提交草稿/g)).toHaveLength(1);
});

it("通过 /resume 切换同工作区的会话，等用户提问才请求模型", async () => {
	const entry = {
		schemaVersion: 1,
		sessionId: "history",
		runId: null,
		entryId: "previous",
		timestamp,
		type: "message_committed",
		payload: { message: { ...answer.message, role: "user", messageId: "previous", content: "历史内容" } },
	} as const satisfies SessionEntry;
	const store = await seed("history", [entry]);
	const other = join(root, "other");
	await mkdir(other);
	await seed("other-session", [], other);
	const model = new ScriptedModel([() => answer]);
	const cli = launch([], model);
	cli.input.write("/resume\n");
	await vi.waitFor(() => expect(cli.output()).toContain("历史内容"));
	expect(cli.output()).not.toContain("other-session");
	cli.input.write("history\n");
	await vi.waitFor(() => expect(cli.output()).toContain("已打开会话 history"));
	expect(model.requests).toHaveLength(0);
	cli.input.write("继续提问\n");
	await vi.waitFor(() => expect(cli.output()).toContain("model_stop"));
	cli.input.write("/exit\n");
	expect(await cli.result).toBe(0);
	expect(model.requests[0]?.messages.slice(-2).map((message) => message.content)).toEqual(["历史内容", "继续提问"]);
	expect((await store.readEntries("history")).at(-1)?.type).toBe("run_end");
});

it("普通提问保留旧补充，/continue 只接最近任务并先读取未知修改，完成可跨重启去重", async () => {
	const sessionId = "unfinished";
	const common = { schemaVersion: 1, sessionId, runId: "old", timestamp } as const;
	const entries: SessionEntry[] = [
		{ ...common, entryId: "older-start", runId: "older", type: "run_start", payload: { limits } },
		{
			...common,
			entryId: "older-prompt",
			runId: "older",
			type: "message_committed",
			payload: { message: { role: "user", messageId: "older", content: "更早的任务", createdAt: timestamp } },
		},
		{
			...common,
			entryId: "older-queue",
			runId: "older",
			type: "steer_queued",
			payload: { steer: { steerId: "older", content: "其他任务补充", receivedAt: timestamp } },
		},
		{ ...common, entryId: "start", type: "run_start", payload: { limits } },
		{
			...common,
			entryId: "prompt",
			type: "message_committed",
			payload: { message: { role: "user", messageId: "old-prompt", content: "修改 README", createdAt: timestamp } },
		},
		{
			...common,
			entryId: "assistant",
			type: "message_committed",
			payload: {
				message: {
					...answer.message,
					messageId: "old-assistant",
					toolCalls: [{ toolCallId: "edit1", toolName: "edit", argumentsJson: '{"path":"README.md"}' }],
				},
			},
		},
		...["先检查内容", "然后补测试"].map(
			(content, index): SessionEntry => ({
				...common,
				entryId: `queue-${index}`,
				type: "steer_queued",
				payload: { steer: { steerId: `s${index}`, content, receivedAt: timestamp } },
			}),
		),
	];
	const store = await seed(sessionId, entries);
	await writeFile(join(root, "README.md"), "已改好的 README");
	const model = new ScriptedModel([
		() => answer,
		() => ({ ...answer, message: { ...answer.message, messageId: "continued-answer" } }),
	]);
	const cli = launch(["--session", sessionId], model);
	cli.input.write("普通提问\n");
	await vi.waitFor(() => expect(cli.output()).toContain("model_stop"));
	expect(model.requests[0]?.messages.map((message) => message.content)).not.toContain("先检查内容");
	cli.input.write("/continue\n");
	await vi.waitFor(() => expect(cli.output().match(/model_stop/g)).toHaveLength(2));
	cli.input.write("/exit\n");
	expect(await cli.result).toBe(0);
	expect(model.requests[1]?.messages.slice(-3).map((message) => message.content)).toEqual([
		expect.stringContaining("已改好的 README"),
		"先检查内容",
		"然后补测试",
	]);
	expect(model.requests[1]?.messages.map((message) => message.content)).not.toContain("其他任务补充");
	expect(await readFile(join(root, "README.md"), "utf8")).toBe("已改好的 README");
	expect(
		(await store.readEntries(sessionId)).find(
			(entry) => entry.type === "run_start" && entry.payload.continuedFromRunId,
		),
	).toMatchObject({ payload: { continuedFromRunId: "old" } });
	expect((await store.recover(sessionId)).unappliedSteers.map((steer) => steer.steerId)).toEqual(["older"]);
	const restarted = new ScriptedModel([
		() => ({ ...answer, message: { ...answer.message, messageId: "earlier-answer" } }),
	]);
	const reopened = launch(["--session", sessionId], restarted);
	reopened.input.end("/continue\n");
	expect(await reopened.result).toBe(0);
	expect(reopened.output()).toContain("继续任务 更早的任务");
	expect(reopened.output()).not.toContain("继续任务 修改 README");
	expect(restarted.requests[0]?.messages.at(-1)?.content).toBe("其他任务补充");
});

it("续接再次失败后仍指向原任务，已保存的补充只出现一次", async () => {
	const sessionId = "retry-task";
	const common = { schemaVersion: 1, sessionId, runId: "source", timestamp } as const;
	const store = await seed(sessionId, [
		{ ...common, entryId: "start", type: "run_start", payload: { limits } },
		{
			...common,
			entryId: "prompt",
			type: "message_committed",
			payload: { message: { role: "user", messageId: "source-message", content: "原任务", createdAt: timestamp } },
		},
		{
			...common,
			entryId: "steer",
			type: "steer_queued",
			payload: { steer: { steerId: "source-steer", content: "保留补充", receivedAt: timestamp } },
		},
	]);
	const first = launch(["--session", sessionId], new ScriptedModel([]));
	first.input.end("/continue\n");
	await first.result;
	const secondModel = new ScriptedModel([() => answer]);
	const second = launch(["--session", sessionId], secondModel);
	second.input.end("/continue\n");
	expect(await second.result).toBe(0);
	expect(second.output()).toContain("继续任务 原任务");
	expect(secondModel.requests[0]?.messages.filter((message) => message.content === "保留补充")).toHaveLength(1);
	const continued = (await store.readEntries(sessionId)).filter(
		(entry) => entry.type === "run_start" && entry.payload.continuedFromRunId,
	);
	expect(continued).toHaveLength(2);
	expect(continued[1]).toMatchObject({ payload: { continuedFromRunId: continued[0]?.runId } });
	const final = launch(["--session", sessionId], new ScriptedModel([]));
	final.input.end("/continue\n");
	expect(await final.result).toBe(0);
	expect(final.output()).toContain("当前会话没有待续接任务");
});

it.each(["/cancel", "Ctrl+C", "/exit"])(
	"%s 等待实际 Bash 子进程清理及日志保存",
	async (action) => {
		const bash = await resolveBash();
		const sessionId = "cancel-test";
		const store = await seed(sessionId);
		await writeFile(join(root, "existing.txt"), "上一步改动");
		await writeFile(
			join(root, "wait.cjs"),
			'require("node:fs").writeFileSync("child.pid",String(process.pid)); setTimeout(() => {}, 10000);',
		);
		const command = `'${process.execPath.replaceAll("\\", "/").replaceAll("'", "'\\''")}' wait.cjs & wait`;
		const model = new ScriptedModel([
			() => ({
				...answer,
				finishReason: "tool_calls",
				message: {
					...answer.message,
					toolCalls: [
						{ toolCallId: "bash-1", toolName: "bash", argumentsJson: JSON.stringify({ command, timeout: 8 }) },
					],
				},
			}),
		]);
		const cli = launch(["--session", sessionId, ...(action === "Ctrl+C" ? ["--prompt", "测试取消"] : [])], model, {
			FISHCODE_BASH_PATH: bash,
		});
		if (action !== "Ctrl+C") cli.input.write("测试取消\n");
		const pidPath = join(root, "child.pid");
		await vi.waitFor(async () => expect(Number(await readFile(pidPath, "utf8"))).toBeGreaterThan(0), { timeout: 5000 });
		const pid = Number(await readFile(pidPath, "utf8"));
		if (action === "Ctrl+C") cli.interrupt();
		else cli.input.write(`${action}\n`);
		if (action === "/cancel") {
			await vi.waitFor(() => expect(cli.output()).toContain("任务结束 cancelled"), { timeout: 5000 });
			cli.input.write("/exit\n");
		}
		expect(await cli.result).toBe(action === "Ctrl+C" ? 130 : 0);
		expect(cli.output()).toContain("任务结束 cancelled");
		let running = false;
		try {
			process.kill(pid, 0);
			// Linux 可能在回收之前保留已退出进程的记录。
			running = process.platform !== "linux" || !/\) Z /.test(await readFile(`/proc/${pid}/stat`, "utf8"));
		} catch (cause) {
			if (!(cause instanceof Error && "code" in cause && (cause.code === "ESRCH" || cause.code === "ENOENT"))) {
				throw cause;
			}
		}
		expect(running).toBe(false);
		expect(await readFile(join(root, "existing.txt"), "utf8")).toBe("上一步改动");
		expect((await store.readEntries(sessionId)).at(-1)).toMatchObject({
			type: "run_end",
			payload: { result: { stopReason: "cancelled" } },
		});
	},
	15000,
);

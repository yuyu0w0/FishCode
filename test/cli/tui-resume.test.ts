import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runCli } from "../../src/cli/main.ts";
import { RUN_DEFAULTS } from "../../src/config/defaults.ts";
import { SUMMARY_SECTIONS } from "../../src/context/summary-prompt.ts";
import { JsonlStore } from "../../src/session/jsonl-store.ts";
import type { Message } from "../../src/shared/messages.ts";
import type { SessionEntry } from "../../src/shared/sessions.ts";
import { ScriptedModel } from "../helpers/scripted-model.ts";
import { answer, batch, launchTui, pause } from "../helpers/tui-cli.ts";

let root: string;
let store: JsonlStore;
const timestamp = "2000-01-01T00:00:00Z";
const common = { schemaVersion: 1, sessionId: "old", runId: null, timestamp } as const;

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "fish-resume-"));
	store = new JsonlStore(join(root, "state"));
	await store.create({ ...common, workspaceRoot: await realpath(root), createdAt: timestamp, updatedAt: timestamp });
});
afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

function commit(message: Message): SessionEntry {
	return { ...common, entryId: message.messageId, type: "message_committed", payload: { message } };
}

// #13
it("恢复时逐项展示中断任务和补充，单次请求不回显补充正文", async () => {
	const args = ["--session", "old"];
	for (const task of ["甲", "乙"]) {
		const gate = pause();
		const cli = await launchTui(
			root,
			[
				async () => {
					await gate.wait;
					return answer();
				},
			],
			args,
		);
		try {
			cli.screen.send(`${task}\r`);
			await vi.waitFor(() => expect(cli.model.requests).toHaveLength(1));
			cli.screen.send(`${task}的要求\r\x03`);
			await cli.visible("正在收尾");
			gate.release();
			await cli.visible("任务结束 cancelled");
		} finally {
			gate.release();
			await cli.exit();
		}
	}
	let output = "";
	const code = await runCli([...args, "--prompt", "独立任务"], {
		cwd: root,
		env: { FISHCODE_HOME: join(root, "state"), DEEPSEEK_API_KEY: "offline-key" },
		model: new ScriptedModel([() => answer()]),
		write(text) {
			output += text;
		},
	});
	expect(code).toBe(0);
	expect(output).not.toContain("的要求");
	const cli = await launchTui(root, [() => answer("乙完成")], args);
	try {
		expect(cli.screen.text).toMatch(/cancelled.*乙.*待续接补充：乙的要求.*cancelled.*甲.*待续接补充：甲的要求/s);
		cli.screen.send("/continue\r");
		await cli.visible("乙完成");
		expect(cli.screen.text).toContain("待续接补充：甲的要求");
		expect(cli.screen.text).not.toContain("待续接补充：乙的要求");
		expect(cli.model.requests[0]?.messages.at(-1)?.content).toBe("乙的要求");
	} finally {
		await cli.exit();
	}
}, 15000);

// #12
it("长会话菜单的选中项始终在可见窗口内", async () => {
	for (let i = 0; i < 36; i++) {
		await store.create({
			schemaVersion: 1,
			sessionId: `s${i}`,
			workspaceRoot: await realpath(root),
			createdAt: timestamp,
			updatedAt: timestamp,
		});
	}
	const { screen, visible, exit } = await launchTui(root, [], ["--session", "old"]);
	try {
		screen.send("/resume\r");
		await visible("等待选择");
		const viewport = () => screen.text.split("\n").slice(-screen.rows).join("\n");
		expect(viewport()).toContain("› 1. old");
		screen.resize(52, 12);
		await vi.waitFor(() => expect(viewport()).toContain("› 1. old"));
		expect(viewport()).toContain("1 / 37");
		screen.key("\x1b[A");
		await vi.waitFor(() => expect(viewport()).toContain("› 37. s9"));
		screen.resize(100, 30);
		await vi.waitFor(() => expect(viewport()).toContain("26. "));
		screen.key("\x1b");
		await visible("已取消选择会话");
	} finally {
		await exit();
	}
});

// #12、#13
it("会话菜单独占方向键，切换后可调回该会话已接收的补充，普通提问不消耗它", async () => {
	await store.create({
		schemaVersion: 1,
		sessionId: "other",
		workspaceRoot: await realpath(root),
		createdAt: timestamp,
		updatedAt: timestamp,
	});
	const runId = "stopped";
	await store.appendBatch([
		{ ...common, runId, entryId: "start", type: "run_start", payload: { limits: RUN_DEFAULTS } },
		{ ...commit({ role: "user", messageId: "prompt", content: "原问题", createdAt: timestamp }), runId },
		{
			...common,
			runId,
			entryId: "queued",
			type: "steer_queued",
			payload: {
				steer: { steerId: "saved", content: "原补充", receivedAt: timestamp },
			},
		},
	]);
	const { screen, model, visible, exit } = await launchTui(
		root,
		[() => answer("其他回答"), () => answer("收到新问题")],
		["--session", "other"],
	);
	try {
		screen.send("其他问题\r");
		await visible("其他回答");
		screen.send("/resume\r");
		await visible("等待选择");
		screen.key("\x1b[B");
		screen.send("\r\r");
		await vi.waitFor(() => expect(screen.text).toContain("已打开会话 old"));
		expect(screen.text).not.toMatch(/其他回答|其他问题|等待选择/);
		expect(model.requests).toHaveLength(1);
		screen.key("\x1b[A");
		screen.send("另问\r");
		await visible("收到新问题");
		expect(model.requests[1]?.messages.at(-1)?.content).toBe("原补充另问");
		expect((await store.recover("old")).unappliedSteers.map((s) => s.steerId)).toEqual(["saved"]);
	} finally {
		await exit();
	}
});

// #12
it("第 50 条落在并行结果中时保留整组，独立恢复去重后的 100 条输入", async () => {
	const questions = Array.from({ length: 105 }, (_, i) =>
		commit({ role: "user", messageId: String(i), createdAt: timestamp, content: `问题-${i}` }),
	);
	const calls = ["a", "b"].map((path) => ({
		toolCallId: path,
		toolName: "read",
		argumentsJson: JSON.stringify({ path }),
	}));
	await store.appendBatch([
		...questions,
		commit({ role: "user", messageId: "duplicate", createdAt: timestamp, content: "问题-104" }),
		commit({ ...answer("并行读取").message, toolCalls: calls }),
		...calls.map(({ toolCallId }) =>
			commit({ role: "tool", toolCallId, messageId: toolCallId, createdAt: timestamp, content: `结果-${toolCallId}` }),
		),
		...Array.from({ length: 49 }, (_, i) => commit(answer(`回答-${i}`).message)),
	]);
	const { screen, model, visible, exit } = await launchTui(root, [() => answer("新回答")], ["--session", "old"]);
	try {
		expect(screen.text).not.toContain("你：问题-");
		expect(screen.text).toContain("并行读取");
		expect(screen.text).toMatch(/Read a · 执行记录缺失.*Read b · 执行记录缺失/s);
		expect(screen.text).toContain("回答-48");
		expect(model.requests).toHaveLength(0);
		screen.key("\x1b[A");
		await visible("问题-104");
		screen.key("\x1b[A");
		await visible("问题-103");
		for (let i = 0; i < 101; i++) screen.key("\x1b[A");
		await vi.waitFor(() => expect(screen.text).toMatch(/问题-5\s*\n/));
		screen.send("\r");
		await visible("新回答");
		expect(model.requests[0]?.messages.at(-1)?.content).toBe("问题-5");
		expect(model.requests[0]?.messages[1]?.content).toBe("问题-0");
	} finally {
		await exit();
	}
});

// #12
it("重启后只展示已保存的 Edit 差异和 Bash 预览，过期日志不影响恢复", async () => {
	const file = join(root, "out");
	await writeFile(file, "before\n");
	const args = ["--session", "old"];
	const first = await launchTui(
		root,
		[
			batch(["edit", { path: "out", edits: [{ oldText: "before", newText: "after" }] }]),
			batch(["bash", { command: "printf x >> out; printf '\\n%.0s' {1..2010}; printf 'saved-%s' offline-key" }]),
			() => answer("已修改"),
		],
		args,
	);
	try {
		first.screen.send("改文件\r");
		await first.visible("已修改");
	} finally {
		await first.exit();
	}
	const saved = await store.readEntries("old");
	const end = saved.at(-1);
	const log = end?.type === "run_end" && end.payload.result.toolResults[1]?.details?.logPath;
	if (typeof log !== "string") throw new Error("缺少日志");
	await rm(log);
	const { screen, visible, model, exit } = await launchTui(root, [], args);
	try {
		expect(screen.text).toContain("Edit out · 成功");
		expect(screen.text).toContain("Bash printf x >> out");
		expect(screen.text).not.toContain("saved-[已隐藏]");
		screen.key("\x0f");
		await visible("saved-[已隐藏]");
		expect(screen.text).toContain("-before");
		expect(screen.text).toContain("+after");
		expect(screen.text).toContain("临时日志已失效");
		expect(screen.text).toContain("退出码 0");
		expect(screen.output).not.toContain("offline-key");
		expect(model.requests).toHaveLength(0);
		expect(await readFile(file, "utf8")).toBe("after\nx");
		expect(await store.readEntries("old")).toEqual(saved);
	} finally {
		await exit();
	}
}, 20000);

// #13
it("旧会话缺少执行证据时核查字面路径，提示核查 Bash，恢复输入不混入核查内容", async () => {
	const file = join(root, "@data");
	await writeFile(file, "literal-evidence");
	await writeFile(join(root, "data"), "wrong-file");
	const prompt = "继续上次任务：用户原文";
	const runId = "interrupted";
	await store.appendBatch([
		{ ...common, runId, entryId: "start", type: "run_start", payload: { limits: RUN_DEFAULTS } },
		{ ...commit({ role: "user", messageId: "task", content: prompt, createdAt: timestamp }), runId },
		{
			...commit({
				...answer("").message,
				toolCalls: [
					{ toolName: "write", toolCallId: "w", argumentsJson: '{"path":"@data","content":"overwrite"}' },
					{ toolName: "bash", toolCallId: "b", argumentsJson: '{"command":"printf replay >> @data"}' },
				],
			}),
			runId,
		},
		{ ...commit({ role: "tool", toolCallId: "w", messageId: "w", createdAt: timestamp, content: "旧结果" }), runId },
	]);
	const args = ["--session", "old"];
	const cli = await launchTui(root, [() => answer("核查结束")], args);
	try {
		expect(cli.screen.text).toContain("执行记录缺失");
		expect(cli.screen.text).toContain("先读取当前文件确认状态");
		expect(cli.screen.text).toContain("2 项操作待核查");
		expect(cli.screen.text).toContain("结果未知");
		expect(cli.model.requests).toHaveLength(0);
		cli.screen.send("/continue\r");
		await cli.visible("核查结束");
		const verification = cli.model.requests[0]?.messages.at(-1)?.content;
		expect(verification).toContain("literal-evidence");
		expect(verification).not.toContain("wrong-file");
		expect(verification).toContain("上次 bash 的副作用未知");
		expect(await readFile(file, "utf8")).toBe("literal-evidence");
	} finally {
		await cli.exit();
	}
	const reopened = await launchTui(root, [() => answer("新回答")], args);
	try {
		expect(reopened.screen.text).not.toMatch(/中断的任务|待续接|literal-evidence/);
		reopened.screen.key("\x1b[A");
		reopened.screen.send("\r");
		await reopened.visible("新回答");
		expect(reopened.model.requests[0]?.messages.at(-1)?.content).toBe(prompt);
	} finally {
		await reopened.exit();
	}
}, 15000);

// #13
it("旧调用参数损坏仍能恢复卡片，核查失败时不请求模型", async () => {
	const runId = "broken";
	await store.appendBatch([
		{ ...common, runId, entryId: "start", type: "run_start", payload: { limits: RUN_DEFAULTS } },
		{ ...commit({ role: "user", messageId: "task", content: "修改文件", createdAt: timestamp }), runId },
		{
			...commit({ ...answer("").message, toolCalls: [{ toolName: "edit", toolCallId: "e", argumentsJson: "{" }] }),
			runId,
		},
	]);
	const cli = await launchTui(root, [], ["--session", "old"]);
	try {
		expect(cli.screen.text).toContain("Edit · 结果未知");
		cli.screen.send("/continue\r");
		await cli.visible("无法核查上次 edit，工具参数无效");
		expect(cli.model.requests).toHaveLength(0);
	} finally {
		await cli.exit();
	}
});

// #13
it("压缩并写文件后取消，重启等待显式续接，再次取消后合并补充和草稿各一次", async () => {
	await writeFile(
		join(root, "state", "settings.json"),
		JSON.stringify({
			model: { contextWindow: 16000, maxOutputTokens: 8000 },
			context: { keepRecentTokens: 0 },
		}),
	);
	const args = ["--session", "old"];
	const gate = pause();
	const summary = pause();
	const first = await launchTui(
		root,
		[
			() => answer("旧回答", "长".repeat(13000)),
			async () => {
				await summary.wait;
				return answer(SUMMARY_SECTIONS.map(([title]) => `## ${title}\n已压缩`).join("\n"));
			},
			batch(["write", { path: "result", content: "v1" }]),
			async () => {
				await gate.wait;
				return answer();
			},
		],
		args,
	);
	try {
		first.screen.send("旧问题\r");
		await first.visible("任务结束 model_stop");
		first.screen.send("生成文件\r");
		await first.visible("正在压缩上下文");
		first.screen.resize(54, 17);
		first.screen.send("保留");
		await first.visible("保留");
		expect(first.screen.text).toContain("正在压缩上下文");
		summary.release();
		await vi.waitFor(
			() => expect(first.model.requests.map((r) => r.purpose)).toEqual(["agent", "summary", "agent", "agent"]),
			{ timeout: 5000 },
		);
		await first.visible("上下文压缩完成");
		first.screen.resize(100, 30);
		first.screen.send("接口\r\x03");
		await first.visible("正在收尾");
		gate.release();
		await first.visible("任务结束 cancelled");
	} finally {
		summary.release();
		gate.release();
		await first.exit();
	}
	const wait = pause();
	const retry = await launchTui(
		root,
		[
			async () => {
				await wait.wait;
				return answer();
			},
			() => answer("已确认"),
		],
		args,
	);
	try {
		expect(retry.screen.text).toContain("旧回答");
		expect(retry.screen.text).toContain("Write result · 成功");
		expect(retry.screen.text).toContain("cancelled");
		expect(retry.screen.text).toContain("待续接补充：保留接口");
		expect(retry.screen.text).toContain("/continue");
		expect(retry.model.requests).toHaveLength(0);
		retry.screen.send("/continue\r");
		await vi.waitFor(() => expect(retry.model.requests).toHaveLength(1));
		const request = retry.model.requests[0]?.messages.map((m) => m.content);
		expect(request?.join("")).toContain("已压缩");
		expect(request?.slice(-2)).toEqual(["继续上次任务：\n生成文件", "保留接口"]);
		retry.screen.send("增加检查\r\x03补上说明\r");
		await retry.visible("未提交草稿：补上说明");
		wait.release();
		await retry.visible("任务结束 cancelled");
		await retry.visible("空闲");
		retry.screen.send("/continue\r");
		await retry.visible("已确认");
		const resumed = retry.model.requests[1]?.messages.map((m) => m.content);
		expect(resumed?.slice(-3)).toEqual(["继续上次任务：\n生成文件", "增加检查", "补上说明"]);
		expect(resumed?.filter((c) => c === "保留接口")).toHaveLength(1);
		expect(retry.screen.text.match(/保留接口/g)).toHaveLength(1);
		expect(retry.screen.text).not.toContain("未提交草稿");
	} finally {
		wait.release();
		await retry.exit();
	}
	const entries = await store.readEntries("old");
	expect(entries.filter((e) => e.type === "context_checkpoint")).toHaveLength(1);
	expect(entries.filter((e) => e.type === "steer_applied")).toHaveLength(3);
	expect(entries.filter((e) => e.type === "message_committed" && e.payload.message.role === "tool")).toHaveLength(1);
	expect(await readFile(join(root, "result"), "utf8")).toBe("v1");
	const final = await launchTui(root, [], args);
	try {
		expect(final.screen.text).not.toMatch(/待续接|cancelled/);
		final.screen.send("/continue\r");
		await final.visible("当前会话没有待续接任务");
		expect(final.model.requests).toHaveLength(0);
	} finally {
		await final.exit();
	}
}, 20000);

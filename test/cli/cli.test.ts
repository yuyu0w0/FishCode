import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { type CliOptions, runCli } from "../../src/cli/main.ts";
import { SUMMARY_SECTIONS } from "../../src/context/summary-prompt.ts";
import { resolveBash } from "../../src/platform/process-runner.ts";
import { JsonlStore } from "../../src/session/jsonl-store.ts";
import type { SessionEntry } from "../../src/shared/sessions.ts";
import { ScriptedModel } from "../helpers/scripted-model.ts";
import { SimulatedTerminal } from "../helpers/simulated-terminal.ts";
import { batch, pause, answer as reply } from "../helpers/tui-cli.ts";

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

function launch(
	argv: readonly string[],
	model: ScriptedModel,
	env: NodeJS.ProcessEnv = {},
	{
		cwd = root,
		tuiTerminal,
		terminal = Boolean(tuiTerminal),
	}: Pick<CliOptions, "cwd" | "terminal" | "tuiTerminal"> = {},
) {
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
		cwd,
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
		terminal,
		...(tuiTerminal ? { tuiTerminal } : {}),
	});
	return { input, result, output: () => output, interrupt: () => signals.handler() };
}

function usedPercent(screen: SimulatedTerminal) {
	const match = /预计已用 ([\d.]+)%/.exec(screen.text);
	if (!match) throw new Error(`未显示输入预算占用比例\n${screen.text}`);
	return Number(match[1]);
}

function exitTui(screen: SimulatedTerminal, cli: ReturnType<typeof launch>) {
	if (screen.active) screen.send("/exit\r");
	cli.input.end();
	return cli.result;
}

it("默认 TUI 在普通目录中编辑中文、完成首轮问答并释放终端", async () => {
	vi.stubEnv("GIT_CEILING_DIRECTORIES", tmpdir());
	const screen = new SimulatedTerminal();
	let finish = () => {};
	const waiting = new Promise<void>((resolve) => {
		finish = resolve;
	});
	const model = new ScriptedModel([
		async (request, options) => {
			await options.onEvent?.({
				type: "model_delta",
				payload: { requestId: request.requestId, attemptId: "a", channel: "content", text: "完成" },
			});
			await waiting;
			return answer;
		},
	]);
	const cli = launch(["--workspace", root], model, {}, { tuiTerminal: screen });
	try {
		await vi.waitFor(() => expect(screen.text).toContain("已创建会话"));
		expect(screen.text).toContain(root);
		expect(screen.text).toMatch(/FishCode v\d+\.\d+\.\d+/);
		screen.send("检查错\u007f项目");
		await vi.waitFor(() => expect(screen.text).toContain("检查项目"));
		screen.send("\r");
		await vi.waitFor(() => expect(screen.text).toMatch(/你：检查项目[\s\S]*FishCode：完成[\s\S]*运行中/));
		finish();
		await vi.waitFor(() => expect(screen.text).toContain("空闲"));
		expect(model.requests).toHaveLength(1);
		expect(model.requests[0]?.messages.at(-1)?.content).toBe("检查项目");
		expect(cli.output()).toBe("");
	} finally {
		finish();
		await exitTui(screen, cli);
	}
	expect(await cli.result).toBe(0);
	expect(screen.active).toBe(false);
	expect(screen.cursorVisible).toBe(true);
});

it.each([
	{ mode: "管道", stdin: false, stdout: true, argv: [] },
	{ mode: "重定向", stdin: true, stdout: false, argv: [] },
	{ mode: "逐行", stdin: true, stdout: true, argv: ["--no-tui"] },
	{ mode: "单次", stdin: true, stdout: true, argv: ["--prompt", "检查"] },
])("$mode 请求仅使用文本入口", async ({ stdin, stdout, argv }) => {
	const screen = new SimulatedTerminal();
	const model = new ScriptedModel([() => answer]);
	const cli = launch(argv, model, {}, { terminal: { stdin, stdout }, tuiTerminal: screen });
	cli.input.end("检查\n");
	await vi.waitFor(() => expect(screen.active || cli.output().includes("model_stop")).toBe(true));
	if (screen.active) screen.send("/exit\r");
	expect(await cli.result).toBe(0);
	expect(screen.output).toBe("");
	expect(cli.output()).toContain("model_stop");
	expect(cli.output().includes("FishCode>")).toBe(argv.includes("--no-tui"));
	expect(model.requests).toHaveLength(1);
});

it.each(["--prompt", "--no-tui", "回退", "TUI"])("%s 不显示分片中的密钥前缀，普通结尾仍完整显示", async (mode) => {
	const screen = new SimulatedTerminal();
	if (mode === "回退")
		screen.start = () => {
			throw new Error("模拟启动失败");
		};
	let prefix = "";
	const model = new ScriptedModel([
		async (request, options) => {
			for (const text of ["收到 offline-", "key 后缀 off"]) {
				await options.onEvent?.({
					type: "model_delta",
					payload: { requestId: request.requestId, attemptId: "a", channel: "content", text },
				});
				if (text.startsWith("收到")) {
					await vi.waitFor(() => expect(cli.output() + screen.text).toContain("收到"));
					prefix = cli.output() + screen.text;
				}
			}
			return { ...answer, message: { ...answer.message, content: "收到 offline-key 后缀 off" } };
		},
	]);
	const argv = mode === "--prompt" ? ["--prompt", "测试"] : mode === "--no-tui" ? ["--no-tui"] : [];
	const cli = launch(argv, model, {}, { tuiTerminal: screen });
	if (mode === "TUI") {
		await vi.waitFor(() => expect(screen.text).toContain("空闲"));
		screen.send("测试\r");
		await vi.waitFor(() => expect(screen.text).toContain("任务结束"));
		screen.send("/exit\r");
	} else cli.input.end("测试\r");
	expect(await cli.result).toBe(0);
	expect(prefix).toContain("收到");
	expect(prefix).not.toContain("offline-");
	expect(cli.output() + screen.text).toContain("收到 [已隐藏] 后缀 off");
});

it("首次配置释放输入后启动 TUI，编辑区和分段回答都过滤密钥与终端控制字符", async () => {
	const screen = new SimulatedTerminal();
	const key = "private-test-token";
	const model = new ScriptedModel([
		async (request, options) => {
			for (const text of ["回答 private-", "test-token\u001b[2J完毕"]) {
				await options.onEvent?.({
					type: "model_delta",
					payload: { requestId: request.requestId, attemptId: "a", channel: "content", text },
				});
			}
			await vi.waitFor(() => expect(screen.text).toContain("回答 [已隐藏]完毕"));
			return { ...answer, message: { ...answer.message, content: `回答 ${key}\u001b[2J完毕` } };
		},
	]);
	const cli = launch([], model, { DEEPSEEK_API_KEY: undefined }, { tuiTerminal: screen });
	await vi.waitFor(() => expect(cli.output()).toContain("请输入 DeepSeek API Key"));
	expect(screen.active).toBe(false);
	cli.input.write(`${key}\r`);
	await vi.waitFor(() => expect(screen.text).toContain("空闲"));
	try {
		expect(cli.input.listenerCount("keypress")).toBe(0);
		expect(cli.output()).toContain("*".repeat(key.length));
		const setup = cli.output();
		screen.key(`\u001b[200~测试 ${key}\u001b[2J\u001b[201~`);
		await vi.waitFor(() => expect(screen.text).toContain("测试 [已隐藏]"));
		screen.send("\r");
		await vi.waitFor(() => expect(screen.text).toContain("任务结束 model_stop"));
		expect(screen.text).toContain("回答 [已隐藏]");
		expect(screen.text).toContain("完毕");
		expect(screen.output).not.toContain("\u001b[2J");
		expect(cli.output()).toBe(setup);
		expect(setup + screen.output).not.toContain(key);
	} finally {
		cli.interrupt();
		await cli.result;
	}
});

it("TUI 页首按指定工作区显示分支，找不到 Git 时仍可打开项目", async () => {
	const project = join(root, "工作区");
	await mkdir(project);
	await promisify(execFile)("git", ["init", "-b", "feature/demo", project]);
	for (const git of [true, false]) {
		if (!git) vi.stubEnv("PATH", "");
		const screen = new SimulatedTerminal();
		const cli = launch(["--workspace", project], new ScriptedModel([]), {}, { tuiTerminal: screen });
		try {
			await vi.waitFor(() => expect(screen.text).toContain(git ? "空闲" : "输入会话编号"));
			expect(screen.text).toContain(project);
			expect(screen.text.includes("feature/demo")).toBe(git);
			expect(cli.output()).toBe("");
		} finally {
			await exitTui(screen, cli);
		}
	}
});

it.each(["1", "0", "/cancel", "--session"])("TUI 启动时选择 %s，不自动提交任务", async (choice) => {
	const store = await seed("history");
	const screen = new SimulatedTerminal();
	const model = new ScriptedModel([]);
	const explicit = choice === "--session";
	const cli = launch(explicit ? ["--session", "history"] : [], model, {}, { tuiTerminal: screen });
	try {
		if (!explicit) {
			await vi.waitFor(() => expect(screen.text).toContain("0. 新建会话"));
			expect(screen.text).toContain("等待选择");
			expect(screen.text).toContain("1. history");
			screen.send(`${choice}\r`);
		}
		if (choice === "/cancel") await cli.result;
		else {
			await vi.waitFor(() => expect(screen.text).toContain(choice === "0" ? "已创建会话" : "已打开会话 history"));
			expect(screen.text).not.toContain("0. 新建会话");
			expect(screen.text).toContain("空闲");
		}
	} finally {
		await exitTui(screen, cli);
	}
	expect(model.requests).toHaveLength(0);
	expect(await store.listSessions(await realpath(root))).toHaveLength(choice === "0" ? 2 : 1);
	expect(cli.output()).toBe("");
	expect(screen.active).toBe(false);
});

it("TUI 在模型只返回完整回复时也能看到答案，重新打开后内容一致", async () => {
	await seed("one-answer");
	const model = new ScriptedModel([() => answer]);
	for (const first of [true, false]) {
		const screen = new SimulatedTerminal();
		const cli = launch(["--session", "one-answer"], model, {}, { tuiTerminal: screen });
		try {
			await vi.waitFor(() => expect(screen.text).toContain("已打开会话 one-answer"));
			if (first) screen.send("请求完整回答\r");
			await vi.waitFor(() => expect(screen.text).toContain("FishCode：完成"));
			expect(screen.text).toContain("你：请求完整回答");
			expect(model.requests).toHaveLength(1);
		} finally {
			await exitTui(screen, cli);
		}
	}
});

it("单次运行压缩工具结果后，最终答复释放被摘要覆盖的用户原文，底栏与只读查询一致", async () => {
	await writeFile(join(root, "large.txt"), "a".repeat(22000));
	const model = new ScriptedModel([
		batch(["read", { path: "large.txt" }]),
		() => reply(SUMMARY_SECTIONS.map(([title]) => `## ${title}\n无`).join("\n")),
		() => reply("读取完成"),
	]);
	const screen = new SimulatedTerminal();
	const cli = launch(
		[],
		model,
		{ DEEPSEEK_CONTEXT_WINDOW: "16000", DEEPSEEK_MAX_OUTPUT_TOKENS: "8000" },
		{ tuiTerminal: screen },
	);
	try {
		await vi.waitFor(() => expect(screen.text).toContain("空闲"));
		screen.key(`\x1b[200~${"检查".repeat(400)}\x1b[201~`);
		screen.key("\r");
		await vi.waitFor(() => expect(screen.text).toContain("任务结束 model_stop"), { timeout: 5000 });
		expect(model.requests.map((request) => request.purpose)).toEqual(["agent", "summary", "agent"]);
		const after = usedPercent(screen);
		screen.send("/context\r");
		await vi.waitFor(() => expect(screen.text).toContain("预计剩余上下文"));
		expect(usedPercent(screen)).toBe(after);
	} finally {
		await exitTui(screen, cli);
	}
});

it("工具结果提交后，下一轮主请求等待期间能看到本地占用和本次累计用量", async () => {
	await writeFile(join(root, "payload.txt"), "a".repeat(10000));
	const gate = pause();
	const model = new ScriptedModel([
		() => ({
			...answer,
			finishReason: "tool_calls",
			message: {
				...answer.message,
				messageId: "read-request",
				toolCalls: [{ toolCallId: "read", toolName: "read", argumentsJson: '{"path":"payload.txt"}' }],
			},
			usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120, cacheHitTokens: 0, cacheMissTokens: 100 },
			usageIncomplete: false,
		}),
		async () => {
			await gate.wait;
			return { ...answer, usage: { ...answer.usage, inputTokens: 200 } };
		},
	]);
	const screen = new SimulatedTerminal();
	const cli = launch([], model, {}, { tuiTerminal: screen });
	try {
		await vi.waitFor(() => expect(screen.text).toContain("空闲"));
		const initial = usedPercent(screen);
		screen.send("检查文件\r");
		await vi.waitFor(() => expect(model.requests).toHaveLength(2));
		await vi.waitFor(() => expect(usedPercent(screen)).toBeGreaterThan(initial + 12));
		expect(screen.text).toContain("本次输入 100 · 输出 20 token");
		gate.release();
		await vi.waitFor(() => expect(screen.text).toContain("本次输入 300 · 输出 20 token（不完整）"));
	} finally {
		gate.release();
		await exitTui(screen, cli);
	}
});

it("TUI 底栏按有效思考模式刷新预算，累计用量每次运行重新计数", async () => {
	const screen = new SimulatedTerminal();
	const model = new ScriptedModel([
		() => ({
			...answer,
			usage: { inputTokens: 1200, outputTokens: 40, totalTokens: 1240, cacheHitTokens: 900, cacheMissTokens: 300 },
			usageIncomplete: false,
		}),
		() => ({ ...answer, message: { ...answer.message, messageId: "second" } }),
	]);
	const cli = launch(
		[],
		model,
		{
			DEEPSEEK_MODEL: "deepseek-flash",
			DEEPSEEK_CONTEXT_WINDOW: "200000",
			DEEPSEEK_MAX_OUTPUT_TOKENS: undefined,
		},
		{ tuiTerminal: screen },
	);
	const visible = (text: string) => vi.waitFor(() => expect(screen.text).toContain(text));
	try {
		await visible("deepseek-flash · 思考 off");
		const initial = usedPercent(screen);
		expect(initial).toBeGreaterThan(0);
		screen.send("/effort max\r");
		await visible("deepseek-flash · 思考 max");
		expect(usedPercent(screen)).toBeGreaterThan(initial);
		screen.send("第一轮\r");
		await visible("本次输入 1,200 · 输出 40 token");
		await visible("空闲");
		screen.send("/context\r");
		await visible("输入缓存命中 900 token · 未命中 300 token");
		await visible("/ 66,880 token");
		screen.send("第二轮\r");
		await vi.waitFor(() => expect(screen.text.match(/任务结束 model_stop/g)).toHaveLength(2));
		expect(screen.text).toContain("本次用量未知");
		expect(screen.text).not.toContain("本次输入 1,200");
		expect(model.requests).toHaveLength(2);
	} finally {
		await exitTui(screen, cli);
	}
});

it("TUI 用方向键确认模型和推理强度，下一次请求采用所选值", async () => {
	const screen = new SimulatedTerminal();
	const model = new ScriptedModel([() => answer]);
	const cli = launch(
		[],
		model,
		{ DEEPSEEK_CONTEXT_WINDOW: "200000", DEEPSEEK_MODEL: "deepseek-flash" },
		{ tuiTerminal: screen },
	);
	try {
		await vi.waitFor(() => expect(screen.text).toContain("空闲"));
		screen.send("/model\r");
		await vi.waitFor(() => expect(screen.text).toContain("选择模型"));
		screen.key("\x1b[B");
		// 连按确认时，第二次回车不能把选项编号发成新任务。
		screen.send("\r\r");
		await vi.waitFor(() => expect(screen.text).toContain("模型已设为 deepseek-v4-pro"));
		screen.send("/effort\r");
		await vi.waitFor(() => expect(screen.text).toContain("选择推理强度"));
		screen.key("\x1b[A");
		screen.key("\r");
		await vi.waitFor(() => expect(screen.text).toContain("推理强度已设为 max"));
		screen.send("试运行\r");
		await vi.waitFor(() => expect(screen.text).toContain("任务结束 model_stop"));
		expect(model.requests).toMatchObject([{ model: "deepseek-v4-pro", thinking: "enabled", reasoningEffort: "max" }]);
		expect(model.requests[0]?.messages.at(-1)?.content).toBe("试运行");
	} finally {
		await exitTui(screen, cli);
	}
});

it("TUI 在模型菜单按 Esc 只取消选择", async () => {
	const screen = new SimulatedTerminal();
	const cli = launch([], new ScriptedModel([]), {}, { tuiTerminal: screen });
	try {
		await vi.waitFor(() => expect(screen.text).toContain("空闲"));
		screen.send("/model\r");
		await vi.waitFor(() => expect(screen.text).toContain("等待选择"));
		screen.key("\u001b");
		await vi.waitFor(() => expect(screen.text).toContain("已取消选择"));
		expect(screen.active).toBe(true);
	} finally {
		await exitTui(screen, cli);
	}
});

it("TUI 指定不存在的会话时在界面内报告错误、脱敏并释放终端", async () => {
	const screen = new SimulatedTerminal();
	const cli = launch(["--session", "offline-key"], new ScriptedModel([]), {}, { tuiTerminal: screen });
	expect(await cli.result).toBe(2);
	await vi.waitFor(() => expect(screen.text).toContain("没有找到会话 [已隐藏]"));
	expect(screen.output).not.toContain("offline-key");
	expect(cli.output()).toBe("");
	expect(screen.active).toBe(false);
	expect(screen.cursorVisible).toBe(true);
});

it.each(["start", "write"])("TUI 初始化 %s 失败后先释放键盘和光标，再由逐行入口提交一次", async (fault) => {
	const screen = new SimulatedTerminal();
	const fail = () => {
		throw new Error("初始化故障 offline-key\u001b[2J");
	};
	if (fault === "start") {
		const start = screen.start.bind(screen);
		screen.start = (input) => {
			start(input);
			screen.hideCursor();
			fail();
		};
	} else screen.write = fail;
	const model = new ScriptedModel([() => answer]);
	const cli = launch([], model, {}, { tuiTerminal: screen });
	await vi.waitFor(() => expect(cli.output()).toContain("FishCode>"));
	expect(screen.active).toBe(false);
	expect(screen.cursorVisible).toBe(true);
	expect(cli.output()).toContain("逐行");
	expect(cli.output()).not.toContain("offline-key");
	expect(cli.output()).not.toContain("\u001b");
	cli.input.end("回退后提问\r");
	expect(await cli.result).toBe(0);
	expect(model.requests).toHaveLength(1);
	expect(model.requests[0]?.messages.at(-1)?.content).toBe("回退后提问");
	expect(await new JsonlStore(state).listSessions(await realpath(root))).toHaveLength(1);
});

it.each([["--no-tui=true"], ["--no-tui", "true"], ["--no-tui", "--no-tui"]])(
	"逐行模式开关拒绝赋值或重复指定 %s",
	async (...argv) => {
		const cli = launch(argv, new ScriptedModel([]));
		cli.input.end();
		expect(await cli.result).toBe(2);
	},
);

it("首次交互启动保存全局配置，另一个项目启动时直接复用", async () => {
	const key = "dummy-first-setup-key";
	const env = { DEEPSEEK_API_KEY: undefined, DEEPSEEK_CONTEXT_WINDOW: undefined };
	const model = new ScriptedModel([]);
	const first = launch(["--no-tui"], model, env, { terminal: true });
	await vi.waitFor(() => expect(first.output()).toContain("请输入 DeepSeek API Key"));
	first.input.write(key);
	await vi.waitFor(() => expect(first.output().endsWith("*".repeat(key.length))).toBe(true));
	first.input.write("x\u007f");
	await vi.waitFor(() => expect(first.output().endsWith("*\b \b")).toBe(true));
	expect(first.output()).not.toContain(key);
	first.input.write("\r");
	await vi.waitFor(() => expect(first.output()).toContain("FishCode>"));
	first.input.end();
	expect(await first.result).toBe(0);
	const saved = await readFile(join(state, ".env"), "utf8");
	expect(saved).toBe(`DEEPSEEK_API_KEY=${key}\n`);
	expect(first.output()).not.toContain(key);
	expect(first.output()).not.toContain("请输入 DeepSeek 上下文窗口");
	await expect(readFile(join(root, ".env"))).rejects.toMatchObject({ code: "ENOENT" });

	const otherProject = join(root, "other-project");
	await mkdir(otherProject);
	const second = launch(["--no-tui"], model, { ...env, DEEPSEEK_API_KEY: "  " }, { cwd: otherProject, terminal: true });
	await vi.waitFor(() => expect(second.output()).toContain("FishCode>"));
	second.input.end();
	expect(await second.result).toBe(0);
	expect(second.output()).not.toContain("请输入 DeepSeek API Key");
	expect(await readFile(join(state, ".env"), "utf8")).toBe(saved);
	expect(model.requests).toHaveLength(0);
	const store = new JsonlStore(state);
	const [session] = await store.listSessions(await realpath(root));
	expect(session).toBeDefined();
	const entries = await store.readEntries(session?.sessionId ?? "missing");
	expect(entries.map((entry) => entry.type)).toEqual(["session_metadata"]);
	expect(JSON.stringify(entries)).not.toContain(key);
});

it.each(["Ctrl+C", "EOF"])("首次配置收到 %s 时退出且不创建 .env", async (action) => {
	const cli = launch(["--no-tui"], new ScriptedModel([]), { DEEPSEEK_API_KEY: undefined }, { terminal: true });
	await vi.waitFor(() => expect(cli.output()).toContain("请输入 DeepSeek API Key"));
	if (action === "Ctrl+C") cli.input.write("\u0003");
	else cli.input.end();
	expect(await cli.result).toBe(130);
	await expect(readFile(join(state, ".env"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("已有 .env 缺少 Key 时提示配置路径，保留原文件", async () => {
	const dotenv = join(state, ".env");
	const original = "# 自定义配置\nDEEPSEEK_CONTEXT_WINDOW=32000\n";
	await mkdir(state);
	await writeFile(dotenv, original);
	const cli = launch(["--no-tui"], new ScriptedModel([]), { DEEPSEEK_API_KEY: undefined }, { terminal: true });
	expect(await cli.result).toBe(2);
	expect(cli.output()).toContain(dotenv);
	expect(cli.output()).not.toContain("请输入 DeepSeek API Key");
	expect(await readFile(dotenv, "utf8")).toBe(original);
});

it.each([
	{ argv: ["--prompt", "检查项目"], terminal: true },
	{ argv: [], terminal: false },
])("非交互启动缺少 Key 时直接报错", async ({ argv, terminal }) => {
	const cli = launch(argv, new ScriptedModel([]), { DEEPSEEK_API_KEY: undefined }, { terminal });
	expect(await cli.result).toBe(2);
	expect(cli.output()).toContain("DEEPSEEK_API_KEY");
	expect(cli.output()).not.toContain("请输入 DeepSeek API Key");
	await expect(readFile(join(state, ".env"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("首次配置期间另一个进程已创建 .env 时使用该文件", async () => {
	const cli = launch(["--no-tui"], new ScriptedModel([]), { DEEPSEEK_API_KEY: undefined }, { terminal: true });
	await vi.waitFor(() => expect(cli.output()).toContain("请输入 DeepSeek API Key"));
	const dotenv = join(state, ".env");
	await mkdir(state);
	await writeFile(dotenv, "DEEPSEEK_API_KEY=other-process-key\n");
	cli.input.write("dummy-late-key\r");
	await vi.waitFor(() => expect(cli.output()).toContain("FishCode>"));
	cli.input.end();
	expect(await cli.result).toBe(0);
	expect(await readFile(dotenv, "utf8")).toBe("DEEPSEEK_API_KEY=other-process-key\n");
});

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

it("/context 在重启后直接显示最近一次主请求用量", async () => {
	const store = await seed("context-usage");
	await writeFile(join(root, "example.txt"), "测试内容");
	const model = new ScriptedModel([
		() => ({
			...answer,
			finishReason: "tool_calls",
			message: {
				...answer.message,
				messageId: "tool-request",
				toolCalls: [{ toolCallId: "read-example", toolName: "read", argumentsJson: '{"path":"example.txt"}' }],
			},
			usage: { inputTokens: 10000, outputTokens: 200, totalTokens: 10200, cacheHitTokens: 4000, cacheMissTokens: 6000 },
			usageIncomplete: false,
		}),
		() => ({ ...answer, usage: { ...answer.usage, inputTokens: 12000 } }),
	]);
	expect(await launch(["--session", "context-usage", "--prompt", "检查文件"], model).result).toBe(0);
	expect((await store.readEntries("context-usage")).at(-1)).toMatchObject({
		type: "run_end",
		payload: { result: { usage: { inputTokens: 22000 } } },
	});
	const noUsage = new ScriptedModel([() => ({ ...answer, message: { ...answer.message, messageId: "no-usage" } })]);
	expect(await launch(["--session", "context-usage", "--prompt", "追加问题"], noUsage).result).toBe(0);
	const before = await store.readEntries("context-usage");
	const reopenedModel = new ScriptedModel([]);
	const cli = launch(["--session", "context-usage"], reopenedModel);
	cli.input.end("/context\n");
	expect(await cli.result).toBe(0);
	expect(cli.output()).toContain("最近一次有用量的主请求 · API 实测");
	expect(cli.output()).toContain("输入 12,000 token · 输出 — token · 合计 — token");
	expect(cli.output()).not.toContain("本地估算");
	expect(cli.output()).toMatch(/预计剩余上下文 [\d,]+ \/ 21,760 token（\d+(?:\.\d)?%）/);
	expect(reopenedModel.requests).toHaveLength(0);
	expect(await store.readEntries("context-usage")).toEqual(before);
});

it.each([false, true])("/context 在旧会话中本地估算（超预算=%s）", async (overBudget) => {
	const sessionId = "legacy-context";
	const store = await seed(sessionId, [
		{
			schemaVersion: 1,
			sessionId,
			runId: null,
			entryId: "legacy-message",
			timestamp,
			type: "message_committed",
			payload: {
				message: {
					role: "user",
					messageId: "legacy-message",
					createdAt: timestamp,
					content: "旧记录".repeat(overBudget ? 15000 : 1),
				},
			},
		},
	]);
	const before = await store.readEntries(sessionId);
	const model = new ScriptedModel([]);
	const cli = launch(["--session", sessionId], model);
	cli.input.end("/context\n");
	expect(await cli.result).toBe(0);
	expect(cli.output()).toContain("当前上下文 · 本地估算");
	const estimated = /预计输入 ([\d,]+) token · 可用输入预算 21,760 token/.exec(cli.output());
	const remaining = /预计剩余上下文 ([\d,]+) \/ 21,760 token（([\d.]+)%）/.exec(cli.output());
	expect(estimated).not.toBeNull();
	expect(remaining).not.toBeNull();
	const expectedRemaining = Math.max(0, 21760 - Number(estimated?.[1]?.replaceAll(",", "")));
	expect(Number(remaining?.[1]?.replaceAll(",", ""))).toBe(expectedRemaining);
	expect(Number(remaining?.[2])).toBe(Number(((expectedRemaining / 21760) * 100).toFixed(1)));
	expect(cli.output().includes("超预算")).toBe(overBudget);
	expect(model.requests).toHaveLength(0);
	expect(await store.readEntries(sessionId)).toEqual(before);
});

it.each(["/context", "/model", "/effort max"])("Run 期间输入 %s 只提示等待，不保存为补充指令", async (command) => {
	const store = await seed("active-context");
	let finish = () => {};
	const waiting = new Promise<void>((resolve) => {
		finish = resolve;
	});
	const model = new ScriptedModel([
		async () => {
			await waiting;
			return answer;
		},
	]);
	const cli = launch(["--session", "active-context"], model);
	cli.input.write("先处理任务\n");
	try {
		await vi.waitFor(() => expect(model.requests).toHaveLength(1));
		cli.input.write(`${command}\n`);
		await vi.waitFor(() => expect(cli.output()).toContain("请等待当前任务结束"));
	} finally {
		finish();
		cli.input.end();
		await cli.result;
	}
	expect(model.requests).toHaveLength(1);
	const entries = await store.readEntries("active-context");
	expect(entries.filter((entry) => entry.type === "run_start")).toHaveLength(1);
	expect(entries.some((entry) => entry.type === "steer_queued")).toBe(false);
	expect(cli.output()).not.toContain("本地估算");
});

it("/help 列出所有交互命令的用法和说明，无需请求模型", async () => {
	const model = new ScriptedModel([]);
	const cli = launch([], model);
	cli.input.end("/help\n");
	expect(await cli.result).toBe(0);
	expect(cli.output().split("\n")).toEqual(
		expect.arrayContaining([
			expect.stringMatching(/^\/help +\S/),
			expect.stringMatching(/^\/resume +\S/),
			expect.stringMatching(/^\/continue +\S/),
			expect.stringMatching(/^\/context +\S/),
			expect.stringMatching(/^\/model \[模型名\] +\S/),
			expect.stringMatching(/^\/effort \[low\|high\|max\|off\] +\S/),
			expect.stringMatching(/^\/cancel +\S/),
			expect.stringMatching(/^\/exit +\S/),
		]),
	);
	expect(model.requests).toHaveLength(0);
});

it("选择模型和推理强度后使用新选项计算预算并发送任务", async () => {
	const model = new ScriptedModel([
		() => answer,
		() => ({ ...answer, message: { ...answer.message, messageId: "second-answer" } }),
	]);
	const cli = launch([], model, {
		DEEPSEEK_MODEL: "deepseek-flash",
		DEEPSEEK_CONTEXT_WINDOW: "200000",
		DEEPSEEK_MAX_OUTPUT_TOKENS: undefined,
	});
	try {
		cli.input.write("/model\n");
		await vi.waitFor(() => expect(cli.output()).toContain("1. deepseek-flash（当前）"));
		cli.input.write("/help\n");
		await vi.waitFor(() => expect(cli.output()).toContain("/model [模型名]  "));
		cli.input.write("9\n");
		await vi.waitFor(() => expect(cli.output()).toContain("无效的选项"));
		cli.input.write("2\n");
		await vi.waitFor(() => expect(cli.output()).toContain("模型已设为 deepseek-v4-pro"));

		cli.input.write("/effort\n");
		await vi.waitFor(() => expect(cli.output()).toContain("4. off（当前）"));
		cli.input.write("max\n");
		await vi.waitFor(() => expect(cli.output()).toContain("推理强度已设为 max"));
		cli.input.write("/context\n");
		await vi.waitFor(() => expect(cli.output()).toContain("可用输入预算 66,880 token"));
		expect(model.requests).toHaveLength(0);

		cli.input.write("检查设置\n");
		await vi.waitFor(() => expect(cli.output().match(/任务结束 model_stop/g)).toHaveLength(1));
		cli.input.write("/effort off\n");
		await vi.waitFor(() => expect(cli.output()).toContain("已关闭思考"));
		cli.input.write("关闭后再问\n");
		await vi.waitFor(() => expect(cli.output().match(/任务结束 model_stop/g)).toHaveLength(2));
	} finally {
		cli.input.end();
		await cli.result;
	}
	expect(model.requests).toMatchObject([
		{ model: "deepseek-v4-pro", thinking: "enabled", reasoningEffort: "max" },
		{ model: "deepseek-v4-pro", thinking: "disabled" },
	]);
	expect(
		model.requests[1]?.messages.filter((message) => message.role === "user").map((message) => message.content),
	).toEqual(["检查设置", "关闭后再问"]);
});

it("关闭思考后跨工作区重启保留偏好和其他设置，重新开启沿用最后的有效强度", async () => {
	const other = join(root, "other");
	await mkdir(other);
	await mkdir(state);
	const settings = join(state, "settings.json");
	await writeFile(settings, JSON.stringify({ schemaVersion: 1, model: { maxRetries: 0 }, run: { maxTurns: 3 } }));
	const env = {
		DEEPSEEK_MODEL: undefined,
		DEEPSEEK_THINKING: undefined,
		DEEPSEEK_REASONING_EFFORT: undefined,
		DEEPSEEK_CONTEXT_WINDOW: "200000",
	};
	const model = new ScriptedModel([() => answer, () => answer]);
	const cli = launch(["--no-tui"], model, env);
	cli.input.end("/model deepseek-v4-pro\n/effort max\n/effort off\n/effort invalid\n");
	expect(await cli.result).toBe(0);
	expect(await launch(["--prompt", "跨项目"], model, env, { cwd: other }).result).toBe(0);
	expect(model.requests[0]).toMatchObject({ model: "deepseek-v4-pro", thinking: "disabled", reasoningEffort: "max" });
	const saved: unknown = JSON.parse(await readFile(settings, "utf8"));
	expect(saved).toEqual({
		schemaVersion: 1,
		model: { maxRetries: 0, model: "deepseek-v4-pro", thinking: "disabled", reasoningEffort: "max" },
		run: { maxTurns: 3 },
	});
	expect(await launch(["--prompt", "重启思考"], model, { ...env, DEEPSEEK_THINKING: "enabled" }).result).toBe(0);
	expect(model.requests[1]).toMatchObject({ thinking: "enabled", reasoningEffort: "max" });
});

it("进程环境和用户 .env 按字段覆盖全局偏好，切换时说明重启后的值", async () => {
	await mkdir(state);
	await writeFile(join(state, ".env"), "DEEPSEEK_MODEL=deepseek-v4-pro\nDEEPSEEK_REASONING_EFFORT=low\n");
	const env = {
		DEEPSEEK_MODEL: "deepseek-flash",
		DEEPSEEK_THINKING: undefined,
		DEEPSEEK_REASONING_EFFORT: undefined,
		DEEPSEEK_CONTEXT_WINDOW: "200000",
	};
	const model = new ScriptedModel([() => answer, () => answer]);
	const cli = launch([], model, env);
	cli.input.end("/model 2\n/effort max\n本次\n");
	expect(await cli.result).toBe(0);
	expect(cli.output()).toMatch(/重启.*环境变量 DEEPSEEK_MODEL.*deepseek-flash/);
	expect(cli.output()).toMatch(/重启.*\.env.*DEEPSEEK_REASONING_EFFORT.*low/);
	expect(await launch(["--prompt", "重启"], model, env).result).toBe(0);
	expect(model.requests).toMatchObject([
		{ model: "deepseek-v4-pro", thinking: "enabled", reasoningEffort: "max" },
		{ model: "deepseek-flash", thinking: "enabled", reasoningEffort: "low" },
	]);
});

it("环境覆盖会导致重启超预算时拒绝切换，原设置仍可启动", async () => {
	await mkdir(state);
	const path = join(state, "settings.json");
	const original = JSON.stringify({ model: { thinking: "disabled" } });
	await writeFile(path, original);
	const env = {
		DEEPSEEK_CONTEXT_WINDOW: "100000",
		DEEPSEEK_THINKING: undefined,
		DEEPSEEK_REASONING_EFFORT: "max",
		DEEPSEEK_MAX_OUTPUT_TOKENS: undefined,
	};
	const model = new ScriptedModel([() => answer, () => answer]);
	const cli = launch([], model, env);
	cli.input.end("/effort high\n继续\n");
	expect(await cli.result).toBe(0);
	expect(cli.output()).toMatch(/重启.*DEEPSEEK_REASONING_EFFORT.*预算/);
	expect(await readFile(path, "utf8")).toBe(original);
	expect(await launch(["--prompt", "再次启动"], model, env).result).toBe(0);
	expect(model.requests.map((request) => request.thinking)).toEqual(["disabled", "disabled"]);
});

it("菜单保存失败说明原因，保留本进程选择和外部修改的文件", async () => {
	const model = new ScriptedModel([() => answer]);
	const cli = launch([], model);
	try {
		cli.input.write("/model\n");
		await vi.waitFor(() => expect(cli.output()).toContain("选择模型"));
		const path = join(state, "settings.json");
		await writeFile(path, "{bad");
		cli.input.end("2\n检查切换\n");
		expect(await cli.result).toBe(0);
		expect(cli.output()).toMatch(/保存失败.*本进程.*不是有效 JSON/);
		expect(model.requests[0]?.model).toBe("deepseek-v4-pro");
		expect(await readFile(path, "utf8")).toBe("{bad");
	} finally {
		cli.input.end();
	}
});

it("取消模型菜单和拒绝超预算的推理强度时保留当前设置", async () => {
	const model = new ScriptedModel([() => answer]);
	const cli = launch([], model, { DEEPSEEK_MODEL: "deepseek-flash", DEEPSEEK_MAX_OUTPUT_TOKENS: undefined });
	try {
		cli.input.write("/model\n");
		await vi.waitFor(() => expect(cli.output()).toContain("2. deepseek-v4-pro"));
		cli.input.write("/cancel\n");
		await vi.waitFor(() => expect(cli.output()).toContain("已取消选择"));
		cli.input.write("/effort\nmax\n");
		await vi.waitFor(() => expect(cli.output()).toContain("输入预算必须大于零"));
		await expect(readFile(join(state, "settings.json"))).rejects.toMatchObject({ code: "ENOENT" });
		expect(model.requests).toHaveLength(0);
		cli.input.write("保持原设置\n");
		await vi.waitFor(() => expect(cli.output()).toContain("任务结束 model_stop"));
	} finally {
		cli.input.end();
		await cli.result;
	}
	expect(model.requests).toMatchObject([{ model: "deepseek-flash", thinking: "disabled" }]);
});

it("交互启动先列出当前项目历史，选择旧会话后才接收任务", async () => {
	const store = await seed("history", [
		{
			schemaVersion: 1,
			sessionId: "history",
			runId: null,
			entryId: "first-message",
			timestamp,
			type: "message_committed",
			payload: { message: { role: "user", messageId: "previous", createdAt: timestamp, content: "以前的任务" } },
		},
	]);
	const other = join(root, "other");
	await mkdir(other);
	await seed("other-session", [], other);
	const model = new ScriptedModel([() => answer]);
	const cli = launch(["--no-tui"], model, {}, { terminal: true });
	await vi.waitFor(() => expect(cli.output()).toContain("0. 新建会话"));
	expect(cli.output()).toContain("以前的任务");
	expect(cli.output()).not.toContain("other-session");
	expect(model.requests).toHaveLength(0);
	expect((await store.listSessions(await realpath(root))).map((session) => session.sessionId)).toEqual(["history"]);
	cli.input.write("1\r");
	await vi.waitFor(() => expect(cli.output()).toContain("已打开会话 history"));
	await vi.waitFor(() => expect(cli.output()).toContain("FishCode>"));
	expect(cli.output()).toContain("你：以前的任务\nFishCode>");
	expect(model.requests).toHaveLength(0);
	cli.input.write("继续提问\r");
	await vi.waitFor(() => expect(cli.output()).toContain("model_stop"));
	cli.input.write("/exit\r");
	expect(await cli.result).toBe(0);
	expect(model.requests[0]?.messages.slice(-2).map((message) => message.content)).toEqual(["以前的任务", "继续提问"]);
	expect((await store.listSessions(await realpath(root))).map((session) => session.sessionId)).toEqual(["history"]);
});

it("交互启动有历史时，选择 0 才创建新会话", async () => {
	const store = await seed("history");
	const model = new ScriptedModel([]);
	const cli = launch(["--no-tui"], model, {}, { terminal: true });
	await vi.waitFor(() => expect(cli.output()).toContain("0. 新建会话"));
	cli.input.write("9\r");
	await vi.waitFor(() => expect(cli.output()).toContain("无效的会话选择"));
	expect(await store.listSessions(await realpath(root))).toHaveLength(1);
	cli.input.write("0\r");
	await vi.waitFor(() => expect(cli.output()).toContain("FishCode>"));
	cli.input.end();
	expect(await cli.result).toBe(0);
	expect(await store.listSessions(await realpath(root))).toHaveLength(2);
	expect(model.requests).toHaveLength(0);
});

it("启动时取消选择会话，直接退出且不创建会话", async () => {
	const store = await seed("history");
	const cli = launch(["--no-tui"], new ScriptedModel([]), {}, { terminal: true });
	await vi.waitFor(() => expect(cli.output()).toContain("0. 新建会话"));
	cli.input.write("/cancel\r");
	expect(await cli.result).toBe(0);
	expect(await store.listSessions(await realpath(root))).toHaveLength(1);
});

it("当前项目没有历史时直接新建会话", async () => {
	const other = join(root, "other");
	await mkdir(other);
	const store = await seed("other-session", [], other);
	const cli = launch(["--no-tui"], new ScriptedModel([]), {}, { terminal: true });
	await vi.waitFor(() => expect(cli.output()).toContain("FishCode>"));
	cli.input.end();
	expect(await cli.result).toBe(0);
	expect(cli.output()).not.toContain("0. 新建会话");
	expect(await store.listSessions(await realpath(root))).toHaveLength(1);
});

it("交互终端显式指定 --session 或 --prompt 时直接启动", async () => {
	await seed("history", [
		{
			schemaVersion: 1,
			sessionId: "history",
			runId: null,
			entryId: "first-message",
			timestamp,
			type: "message_committed",
			payload: { message: { role: "user", messageId: "previous", createdAt: timestamp, content: "之前的正文" } },
		},
	]);
	const reopen = launch(["--no-tui", "--session", "history"], new ScriptedModel([]), {}, { terminal: true });
	await vi.waitFor(() => expect(reopen.output()).toContain("FishCode>"));
	reopen.input.end();
	expect(await reopen.result).toBe(0);
	expect(reopen.output()).toContain("已打开会话 history");
	expect(reopen.output()).toContain("你：之前的正文\nFishCode>");
	expect(reopen.output()).not.toContain("0. 新建会话");

	const model = new ScriptedModel([() => answer]);
	const single = launch(["--session", "history", "--prompt", "脚本任务"], model, {}, { terminal: true });
	expect(await single.result).toBe(0);
	expect(single.output()).not.toContain("0. 新建会话");
	expect(single.output()).not.toContain("之前的正文");
	expect(model.requests).toHaveLength(1);
});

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

it("通过 /resume 切换同工作区的会话，展示历史后等待用户提问", async () => {
	const common = { schemaVersion: 1, sessionId: "history", runId: null, timestamp, type: "message_committed" } as const;
	const store = await seed("history", [
		{
			...common,
			entryId: "previous",
			payload: { message: { role: "user", messageId: "previous", createdAt: timestamp, content: "历史内容" } },
		},
		{
			...common,
			entryId: "tool-request",
			payload: {
				message: {
					...answer.message,
					messageId: "tool-request",
					content: null,
					toolCalls: [{ toolCallId: "read-file", toolName: "read", argumentsJson: '{"path":"example.txt"}' }],
				},
			},
		},
		{
			...common,
			entryId: "tool-result",
			payload: {
				message: {
					role: "tool",
					messageId: "tool-result",
					createdAt: timestamp,
					toolCallId: "read-file",
					content: "历史工具结果",
				},
			},
		},
		{
			...common,
			entryId: "previous-answer",
			payload: {
				message: {
					...answer.message,
					messageId: "previous-answer",
					content: "历史回答\n第二行",
					reasoningContent: "历史推理",
				},
			},
		},
	]);
	const other = join(root, "other");
	await mkdir(other);
	await seed("other-session", [], other);
	const model = new ScriptedModel([() => answer]);
	const cli = launch([], model);
	cli.input.write("/resume\n");
	await vi.waitFor(() => expect(cli.output()).toContain("历史内容"));
	expect(cli.output()).not.toContain("历史回答");
	expect(cli.output()).not.toContain("other-session");
	cli.input.write("history\n");
	await vi.waitFor(() => expect(cli.output()).toContain("已打开会话 history"));
	expect(cli.output()).toContain("你：历史内容\nFishCode：历史回答\n第二行\n");
	expect(cli.output()).not.toContain("历史推理");
	expect(cli.output()).not.toContain("历史工具结果");
	expect(model.requests).toHaveLength(0);
	cli.input.write("继续提问\n");
	await vi.waitFor(() => expect(cli.output()).toContain("model_stop"));
	cli.input.write("/exit\n");
	expect(await cli.result).toBe(0);
	expect(model.requests[0]?.messages.slice(-5).map((message) => message.content)).toEqual([
		"历史内容",
		null,
		"历史工具结果",
		"历史回答\n第二行",
		"继续提问",
	]);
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

it("未知命令和空行只提示或忽略，不请求模型也不创建运行", async () => {
	const model = new ScriptedModel([]);
	const cli = launch([], model);
	try {
		cli.input.write("/unknown\n");
		await vi.waitFor(() => expect(cli.output()).toContain("未知命令 /unknown，输入 /help 查看用法"));
		cli.input.write("   \n");
		cli.input.write("/help\n");
		await vi.waitFor(() => expect(cli.output()).toContain("FishCode 交互命令"));
	} finally {
		cli.input.end();
	}
	expect(await cli.result).toBe(0);
	expect(model.requests).toHaveLength(0);
	expect(cli.output()).not.toContain("任务结束");
});

it("--session 指向另一个工作区的会话时返回 2，不请求模型", async () => {
	const other = join(root, "other");
	await mkdir(other);
	await seed("foreign-session", [], other);
	const model = new ScriptedModel([]);
	const cli = launch(["--session", "foreign-session"], model);
	expect(await cli.result).toBe(2);
	expect(cli.output()).toContain("指定的会话属于另一个工作区");
	expect(model.requests).toHaveLength(0);
});

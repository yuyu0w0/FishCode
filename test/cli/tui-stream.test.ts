import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runCli } from "../../src/cli/main.ts";
import type { ModelResponse } from "../../src/model/types.ts";
import { JsonlStore } from "../../src/session/jsonl-store.ts";
import { type ModelStep, ScriptedModel } from "../helpers/scripted-model.ts";
import { SimulatedTerminal } from "../helpers/simulated-terminal.ts";

let root: string;
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "fish-stream-"));
});
afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

function answer(content: string, reasoningContent: string | null = null): ModelResponse {
	return {
		message: {
			role: "assistant",
			messageId: crypto.randomUUID(),
			createdAt: new Date().toISOString(),
			content,
			reasoningContent,
			toolCalls: [],
		},
		finishReason: "stop",
		usage: { inputTokens: null, outputTokens: null, totalTokens: null, cacheHitTokens: null, cacheMissTokens: null },
		usageIncomplete: true,
	};
}

async function launch(steps: ModelStep[], argv: string[] = []) {
	const screen = new SimulatedTerminal();
	const model = new ScriptedModel(steps);
	const result = runCli(argv, {
		cwd: root,
		terminal: true,
		tuiTerminal: screen,
		model,
		input: new PassThrough(),
		env: { FISHCODE_HOME: join(root, "state"), DEEPSEEK_API_KEY: "offline-key", DEEPSEEK_THINKING: "enabled" },
	});
	const visible = (text: string) => vi.waitFor(() => expect(screen.text).toContain(text), { timeout: 3000 });
	await visible("空闲");
	return {
		screen,
		model,
		visible,
		async exit() {
			if (screen.active) screen.send("\u0015/exit\r");
			expect(await result).toBe(0);
		},
	};
}

it("流式失败保留部分回答并且只显示一次原因，后续运行不拼接旧内容", async () => {
	const cli = await launch([
		async ({ requestId }, options) => {
			await options.onEvent?.({
				type: "model_delta",
				payload: { requestId, attemptId: "a", channel: "content", text: "已收到 off" },
			});
			throw new Error("中途故障 offline-key");
		},
		() => answer("重试成功"),
	]);
	try {
		cli.screen.send("开始\r");
		await cli.visible("任务结束 internal_error，中途故障 [已隐藏]");
		expect(cli.screen.text).toContain("FishCode：已收到 off");
		expect(cli.screen.output).not.toContain("offline-key");
		expect(cli.screen.cursorVisible).toBe(true);
		cli.screen.send("再试\r");
		await cli.visible("任务结束 model_stop");
		expect(cli.screen.text).toContain("FishCode：重试成功");
		expect(cli.screen.text.match(/任务结束/g)).toHaveLength(2);
	} finally {
		await cli.exit();
	}
});

it("会话读取在运行开始前失败时，单独的返回结果也展示一次原因", async () => {
	const cli = await launch([]);
	try {
		await rm(join(root, "state", "sessions"), { recursive: true });
		cli.screen.send("开始\r");
		await cli.visible("任务结束 persistence_error");
		expect(cli.screen.text).toContain("ENOENT");
		expect(cli.screen.text.match(/任务结束/g)).toHaveLength(1);
		expect(cli.model.requests).toHaveLength(0);
	} finally {
		await cli.exit();
	}
});

it("恢复会话可展开已保存的思考，不推算耗时，切换会话重置展示状态", async () => {
	const store = new JsonlStore(join(root, "state"));
	const workspaceRoot = await realpath(root);
	const now = new Date().toISOString();
	for (const sessionId of ["old", "other"]) {
		await store.create({ schemaVersion: 1, sessionId, workspaceRoot, createdAt: now, updatedAt: now });
	}
	const first = await launch([() => answer("**原答**", "历史思考 offline-key")], ["--session", "old"]);
	try {
		first.screen.send("问题\r");
		await first.visible("任务结束 model_stop");
		await first.visible("Ctrl+T");
		expect(first.screen.text).not.toMatch(/历史思考|思考\s+\d/);
	} finally {
		await first.exit();
	}
	const cli = await launch([() => answer("另一答", "另一个会话的思考")], ["--session", "old"]);
	try {
		await cli.visible("FishCode：原答");
		expect(cli.screen.text).not.toMatch(/历史思考|思考\s+\d|思考中/);
		cli.screen.key("\u0014");
		await cli.visible("历史思考 [已隐藏]");
		cli.screen.send("/resume\r");
		await cli.visible("等待选择");
		cli.screen.send("other\r");
		await cli.visible("已打开会话 other");
		cli.screen.send("新问题\r");
		await cli.visible("另一答");
		expect(cli.screen.text).not.toMatch(/原答|历史思考|另一个会话的思考/);
		expect(cli.screen.text).toContain("Ctrl+T 展开");
		cli.screen.key("\u0014");
		await cli.visible("另一个会话的思考");
		cli.screen.send("/resume\r");
		await cli.visible("等待选择");
		cli.screen.send("old\r");
		await cli.visible("FishCode：原答");
		expect(cli.screen.text).not.toMatch(/历史思考|另一答/);
		expect(cli.model.requests[0]?.messages.map((m) => m.content)).not.toContain("**原答**");
	} finally {
		await cli.exit();
	}
});

function pauseStream() {
	let finish = () => {};
	const wait = new Promise<void>((resolve) => {
		finish = resolve;
	});
	return { finish, wait };
}

it("思考默认折叠，Ctrl+T 全局展开，关闭思考后隐藏，编辑区仍可用", async () => {
	const { finish, wait } = pauseStream();
	const cli = await launch([
		async ({ requestId }, options) => {
			const ids = { requestId, attemptId: "first" };
			for (const text of ["比较 offline-", "key\u001b[2J 两项"]) {
				await options.onEvent?.({ type: "model_delta", payload: { ...ids, channel: "reasoningContent", text } });
			}
			await wait;
			await options.onEvent?.({ type: "model_delta", payload: { ...ids, channel: "content", text: "首答" } });
			return answer("首答", "比较 offline-key 两项");
		},
		async ({ requestId }, options) => {
			await options.onEvent?.({
				type: "model_delta",
				payload: { requestId, attemptId: "first", channel: "reasoningContent", text: "另一个思路" },
			});
			return answer("再答", "另一个思路");
		},
		() => answer("直接回答", "不应展示"),
	]);
	const { screen, visible } = cli;
	try {
		screen.send("分析\r");
		await visible("思考中");
		expect(screen.output).not.toContain("比较");
		screen.send("追问");
		screen.key("\u0014");
		await visible("比较 [已隐藏] 两项");
		expect(screen.output).not.toContain("offline-key");
		finish();
		await visible("任务结束 model_stop");
		expect(screen.text).toMatch(/思考\s+\d+(?:\.\d+)?\s*(?:ms|s)/);
		screen.send("\r");
		await visible("再答");
		expect(cli.model.requests[1]?.messages.at(-1)?.content).toBe("追问");
		expect(screen.text).toContain("另一个思路");
		screen.key("\u0014");
		await vi.waitFor(() => expect(screen.text).not.toMatch(/比较|另一个思路/));
		screen.send("/effort off\r");
		await visible("已关闭思考");
		screen.key("\u0014");
		screen.send("继续\r");
		await visible("直接回答");
		expect(screen.text).not.toMatch(/Ctrl\+T|不应展示|另一个思路|比较/);
	} finally {
		finish();
		await cli.exit();
	}
});

it("遗漏中间增量时以已保存的完整正文和思考为准", async () => {
	const cli = await launch([
		async ({ requestId }, options) => {
			for (const channel of ["reasoningContent", "content"] as const) {
				for (const text of ["开头", "结尾"]) {
					await options.onEvent?.({ type: "model_delta", payload: { requestId, attemptId: "a", channel, text } });
				}
			}
			return answer("开头**正文**结尾", "开头思路结尾");
		},
	]);
	try {
		cli.screen.send("回答\r");
		await cli.visible("任务结束 model_stop");
		expect(cli.screen.text).toContain("FishCode：开头正文结尾");
		cli.screen.key("\u0014");
		await cli.visible("开头思路结尾");
		expect(cli.screen.text).not.toContain("开头结尾");
	} finally {
		await cli.exit();
	}
});

it.each([
	{ attemptId: "a", finishReason: "aborted" },
	{ attemptId: "b", finishReason: "stop" },
] as const)("只收到尝试 $attemptId 的结束事件时，完整回复不落在上次尝试中", async ({ attemptId, finishReason }) => {
	const cli = await launch([
		async ({ requestId }, options) => {
			await options.onEvent?.({
				type: "model_delta",
				payload: { requestId, attemptId: "a", channel: "content", text: "旧片段" },
			});
			const response = answer("完整回答");
			await options.onEvent?.({
				type: "model_end",
				payload: {
					requestId,
					attemptId,
					purpose: "agent",
					finishReason,
					usage: response.usage,
				},
			});
			return response;
		},
	]);
	try {
		cli.screen.send("提问\r");
		await cli.visible("任务结束 model_stop");
		expect(cli.screen.text).toContain("FishCode：旧片段");
		expect(cli.screen.text).toContain("FishCode：完整回答");
	} finally {
		await cli.exit();
	}
});

it("同一请求的不同尝试和交错请求分别更新，忽略摘要和工具参数，补齐已提交的正文", async () => {
	const cli = await launch([
		async ({ requestId }, options) => {
			const parts = [
				{ requestId, attemptId: "a", channel: "content", text: "第一次" },
				{ requestId: "第二个请求", attemptId: "a", channel: "content", text: "独立" },
				{ requestId: "摘要", attemptId: "s", purpose: "summary", channel: "content", text: "内部摘要" },
				{ requestId, attemptId: "a", channel: "content", text: "尝试" },
				{ requestId, attemptId: "b", channel: "argumentsJson", text: "工具参数" },
				{ requestId, attemptId: "b", channel: "content", text: "最终" },
			] as const;
			for (const payload of parts) await options.onEvent?.({ type: "model_delta", payload });
			return answer("最终**答案**");
		},
		async ({ requestId }, options) => {
			await options.onEvent?.({
				type: "model_delta",
				payload: { requestId, attemptId: "a", channel: "content", text: "下一轮" },
			});
			return answer("下一轮");
		},
	]);
	try {
		cli.screen.send("第一次提问\r");
		await cli.visible("任务结束 model_stop");
		expect(cli.screen.text).toContain("FishCode：第一次尝试");
		expect(cli.screen.text).toContain("FishCode：独立");
		expect(cli.screen.text).toContain("FishCode：最终答案");
		expect(cli.screen.text).not.toMatch(/内部摘要|工具参数/);
		cli.screen.send("再次提问\r");
		await vi.waitFor(() => expect(cli.screen.text.match(/任务结束 model_stop/g)).toHaveLength(2));
		expect(cli.screen.text).toContain("FishCode：下一轮");
		expect(cli.screen.text.match(/FishCode：/g)).toHaveLength(4);
	} finally {
		await cli.exit();
	}
});

it("分段 Markdown 更新同一条回答，编辑中的中文和光标位置不变", async () => {
	const { finish, wait } = pauseStream();
	const cli = await launch([
		async (request, options) => {
			const parts = ["**结论**\n\n```ts\nconst x", " = 42;\n```\n\n已完成"];
			for (const text of parts) {
				await options.onEvent?.({
					type: "model_delta",
					payload: { requestId: request.requestId, attemptId: "a", channel: "content", text },
				});
				await wait;
			}
			return answer(parts.join(""));
		},
		() => answer("已收到"),
	]);
	const { screen, visible } = cli;
	try {
		screen.send("给我示例\r");
		await visible("const x");
		expect(screen.text).toContain("FishCode：结论");
		expect(screen.text).not.toContain("**结论**");
		screen.send("保留测试");
		screen.key("\u001b[D");
		screen.key("\u001b[D");
		await visible("保留测试");
		finish();
		await visible("任务结束 model_stop");
		expect(screen.text).toContain("const x = 42;");
		expect(screen.text).toContain("已完成");
		expect(screen.text.match(/FishCode：/g)).toHaveLength(1);
		expect(screen.cursorVisible).toBe(true);
		screen.send("原\r");
		await visible("已收到");
		expect(cli.model.requests[1]?.messages.at(-1)?.content).toBe("保留原测试");
	} finally {
		finish();
		await cli.exit();
	}
});

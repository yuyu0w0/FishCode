import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { startTui } from "../../src/cli/tui.ts";
import { RUN_DEFAULTS } from "../../src/config/defaults.ts";
import { JsonlStore } from "../../src/session/jsonl-store.ts";
import type { ModelStep } from "../helpers/scripted-model.ts";
import { SimulatedTerminal } from "../helpers/simulated-terminal.ts";
import { answer, batch, launchTui, pause } from "../helpers/tui-cli.ts";

let root: string;
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "fish-stream-"));
});
afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

function launch(steps: ModelStep[], argv?: string[]) {
	return launchTui(root, steps, argv);
}

// #16
it("高频流在约 30 FPS 内合并刷新，缩放、切换思考后保留完整回答和多行编辑位置", async () => {
	const frames: number[] = [];
	const cli = await launch([
		async ({ requestId }, options) => {
			const ids = { requestId, attemptId: "a" };
			await options.onEvent?.({
				type: "model_delta",
				payload: { ...ids, channel: "reasoningContent", text: "推导过程" },
			});
			let text = "";
			for (let i = 0; i < 80; i++) {
				const part = i === 0 ? "计数" : String(i % 10);
				text += part;
				await options.onEvent?.({ type: "model_delta", payload: { ...ids, channel: "content", text: part } });
				await sleep(4);
			}
			return answer(text, "推导过程");
		},
		() => answer("收到草稿"),
	]);
	const { screen, visible } = cli;
	const write = screen.write.bind(screen);
	screen.write = (data) => {
		if (/计数|\d{10}/.test(data)) frames.push(performance.now());
		write(data);
	};
	try {
		screen.send("开始任务\r");
		await visible("FishCode：计数");
		screen.key("\x1b[200~中文\n  保留测试\x1b[201~");
		screen.key("\x1b[D");
		screen.key("\x1b[D");
		screen.key("\x14");
		screen.resize(46, 18);
		await visible("推导过程");
		await visible("任务结束 model_stop");
		expect(frames.length).toBeGreaterThan(2);
		expect(frames.length).toBeLessThanOrEqual(2 + ((frames.at(-1) ?? 0) - (frames[0] ?? 0)) * 0.03);
		screen.resize(110, 30);
		await visible(`FishCode：计数${"1234567890".repeat(7)}123456789`);
		expect(screen.text.match(/FishCode：计数/g)).toHaveLength(1);
		screen.key("\x14");
		screen.send("原\r");
		await visible("收到草稿");
		expect(screen.text).not.toContain("推导过程");
		expect(cli.model.requests[1]?.messages.at(-1)?.content).toBe("中文\n  保留原测试");
	} finally {
		if (screen.active) screen.key("\x03");
		await cli.exit();
	}
}, 15000);

// #16
it("切换会话后迟到的正文、用量和压缩事件不进入当前画面", async () => {
	const terminal = new SimulatedTerminal();
	const tui = await startTui(terminal, root, (text) => text, "offline-key");
	const old = { sessionId: "old", runId: "previous", timestamp: new Date().toISOString() };
	try {
		tui.ui.show({ kind: "session_created", sessionId: "old" });
		await tui.events.publish({ ...old, seq: 1, type: "run_start", payload: { limits: RUN_DEFAULTS } });
		tui.ui.show({ kind: "session_created", sessionId: "new" });
		tui.ui.showBudget?.(
			{ model: "deepseek-flash", thinking: "enabled", reasoningEffort: "high" },
			{ estimatedInputTokens: 100, inputBudgetTokens: 1000 },
		);
		await tui.events.publish({
			...old,
			seq: 2,
			type: "model_delta",
			payload: { requestId: "old", attemptId: "a", channel: "content", text: "旧正文" },
		});
		await tui.events.publish({ ...old, seq: 3, type: "context_update", payload: { tokenDelta: 200, totals: null } });
		await tui.events.publish({
			...old,
			seq: 4,
			type: "compaction_end",
			payload: {
				checkpointId: "old",
				estimatedInputTokensBefore: 400,
				estimatedInputTokensAfter: 50,
				usage: answer().usage,
				error: null,
			},
		});
		tui.ui.show({ kind: "notice", text: "当前会话" });
		await vi.waitFor(() => expect(terminal.text).toContain("当前会话"));
		expect(terminal.text).toContain("预计已用 10%");
		expect(terminal.text).not.toMatch(/旧正文|上下文压缩完成/);
	} finally {
		tui.stop();
	}
});

// #16
it("连续按键也合并刷新，按键触发写失败时退出并恢复光标", async () => {
	const errors: string[] = [];
	const { screen, visible, result } = await launchTui(root, [], [], (message) => errors.push(message));
	const frames: number[] = [];
	const write = screen.write.bind(screen);
	screen.write = (data) => {
		if (data.includes("字")) frames.push(performance.now());
		write(data);
	};
	for (let i = 0; i < 18; i++) {
		screen.key("字");
		await sleep(4);
	}
	await visible("字".repeat(18));
	screen.write = () => {
		throw new Error("输入重绘失败");
	};
	screen.key("a");
	expect(await result).toBe(1);
	expect(errors).toEqual([expect.stringContaining("输入重绘失败")]);
	expect(screen.active).toBe(false);
	expect(screen.cursorVisible).toBe(true);
	expect(frames.length).toBeLessThanOrEqual(2 + ((frames.at(-1) ?? 0) - (frames[0] ?? 0)) * 0.03);
});

// #16
it("长回答后模型菜单缩放保留选择，退出时写失败仍归还终端", async () => {
	const errors: string[] = [];
	const { screen, visible, model, result } = await launchTui(
		root,
		[() => answer("长回答\n\n".repeat(60))],
		[],
		(message) => errors.push(message),
	);
	screen.send("任务\r");
	await visible("任务结束 model_stop");
	screen.send("/model\r");
	await visible("选择模型");
	screen.key("\x1b[B");
	screen.resize(40, 12);
	await vi.waitFor(() => expect(screen.viewport).toContain("› 2. deepseek-v4-pro"));
	screen.key("\r");
	await visible("模型已设为 deepseek-v4-pro");
	expect(model.requests).toHaveLength(1);
	screen.write = () => {
		throw new Error("退出写失败");
	};
	screen.key("\x04");
	expect(await result).toBe(1);
	expect(screen.active).toBe(false);
	expect(screen.cursorVisible).toBe(true);
	expect(errors).toEqual([expect.stringContaining("退出写失败")]);
});

// #16
it("写入文件后流式绘制故障，恢复终端并保存取消记录，重开不重放", async () => {
	const gate = pause();
	const errors: string[] = [];
	const cli = await launchTui(
		root,
		[
			batch(["write", { path: "saved", content: "已写入" }]),
			async ({ requestId }, { signal, onEvent }) => {
				await gate.wait;
				await onEvent?.({
					type: "model_delta",
					payload: { requestId, attemptId: "a", channel: "content", text: "绘制中" },
				});
				if (signal && !signal.aborted)
					await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
				return answer();
			},
		],
		[],
		(message) => errors.push(message),
	);
	const { screen, model, result } = cli;
	screen.send("保存文件\r");
	await cli.visible("Write saved · 成功");
	screen.write = () => {
		throw new Error("断开 offline-key\x1b[2J");
	};
	gate.release();
	expect(await result).toBe(1);
	expect(screen.active).toBe(false);
	expect(screen.cursorVisible).toBe(true);
	expect(errors).toHaveLength(1);
	expect(errors[0]).toContain("断开 [已隐藏]");
	expect(errors[0]).not.toMatch(/offline-key|逐行/);
	expect(errors[0]).not.toContain("\x1b");
	expect(model.requests).toHaveLength(2);
	expect(await readFile(join(root, "saved"), "utf8")).toBe("已写入");
	const store = new JsonlStore(join(root, "state"));
	const [session] = await store.listSessions(await realpath(root));
	if (!session) throw new Error("未保存会话");
	expect((await store.readEntries(session.sessionId)).at(-1)).toMatchObject({
		type: "run_end",
		payload: { result: { stopReason: "cancelled" } },
	});
	const reopened = await launch([], ["--session", session.sessionId]);
	try {
		expect(reopened.screen.text).toContain("Write saved · 成功");
		expect(reopened.screen.text).toMatch(/任务中断（cancelled.*\/continue/);
		expect(reopened.model.requests).toHaveLength(0);
	} finally {
		await reopened.exit();
	}
});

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

it("思考默认折叠，Ctrl+T 全局展开，关闭思考后隐藏，编辑区仍可用", async () => {
	const { release: finish, wait } = pause();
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
	const { release: finish, wait } = pause();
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

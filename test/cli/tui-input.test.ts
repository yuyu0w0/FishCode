import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SUMMARY_SECTIONS } from "../../src/context/summary-prompt.ts";
import { JsonlStore } from "../../src/session/jsonl-store.ts";
import type { ModelStep } from "../helpers/scripted-model.ts";
import { answer, launchTui, pause } from "../helpers/tui-cli.ts";

let root: string;
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "fish-input-"));
});
afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

function lastEditorLine(text: string) {
	const rows = text.split("\n");
	const bottom = rows.findLastIndex((row) => /^─+$/u.test(row.trim()));
	return rows[bottom - 1]?.trim();
}

async function launch(steps: ModelStep[] = [() => answer()]) {
	const { screen, model, visible, result } = await launchTui(root, steps);
	const store = new JsonlStore(join(root, "state"));
	const id = screen.text.match(/已创建会话 (\S+)/u)?.[1];
	if (!id) throw new Error("未创建会话");
	return { screen, model, visible, result, entries: () => store.readEntries(id), id };
}

// #17 Windows Terminal 的括号粘贴会把换行发成单独的回车。
it("Windows Terminal 粘贴的回车在编辑器和请求里均换行", async () => {
	const { screen, model, visible, exit } = await launchTui(root, [() => answer()]);
	try {
		screen.send("你好\n");
		screen.key("\x1b[200~测试甲\r  乙\x1b[201~");
		await visible("测试甲");
		expect(screen.viewport).toMatch(/测试甲 *\n {2}乙/);
		screen.key("\r");
		await visible("任务结束");
		expect(model.requests[0]?.messages.at(-1)?.content).toBe("你好\n测试甲\n  乙");
	} finally {
		if (screen.active) screen.key("\x03");
		await exit();
	}
});

it("多行粘贴可一次撤销，换行与缩进原样提交", async () => {
	const { screen, model, visible, result } = await launch();
	const code = "    函数() {\r\n\treturn 1;\r\n    }\n⇥␍\t\uFE00";
	screen.key("\x1b[200~撤销\n这段\x1b[201~");
	screen.key("\x1f");
	screen.key(`\x1b[200~${code}\x1b[201~`);
	screen.key("\x1b[13;2u");
	screen.send("中文\n末行  \r");
	await visible("任务结束");
	screen.send("/exit\r");
	expect(await result).toBe(0);
	expect(model.requests.map((r) => r.messages.at(-1)?.content)).toEqual([`${code}\n中文\n末行  `]);
});

it("命令候选支持方向键、Tab、回车和 Esc，补全只改光标处的命令", async () => {
	const { screen, model, visible, result } = await launch();
	screen.send("/");
	await visible("/model [模型名]");
	screen.key("\x1b[B");
	screen.key("\t");
	await vi.waitFor(() => {
		expect(screen.text).toContain("/resume");
		expect(screen.text).not.toContain("/model [模型名]");
	});
	screen.send("\x15/ef\r");
	await visible("/effort");
	expect(screen.text).not.toContain("等待选择");
	screen.send(" off\r");
	await visible("已关闭思考");
	screen.send(" high\x01/ef\t\r");
	await visible("推理强度已设为 high");
	screen.send("/co");
	await visible("/continue");
	screen.key("\x1b");
	screen.send(" 作为文本\r");
	await visible("任务结束");
	screen.send("/exit\r");
	expect(await result).toBe(0);
	expect(model.requests[0]?.messages.at(-1)?.content).toBe("/co 作为文本");
});

it("上下键在多行边界浏览最近 100 条输入，去除相邻重复并恢复编辑内容及光标", async () => {
	const gate = pause();
	const { screen, model, visible, result } = await launch([
		async () => {
			await gate.wait;
			return answer();
		},
		() => answer("已合并"),
		() => answer("已收到草稿"),
	]);
	screen.send("初始问题\r");
	await vi.waitFor(() => expect(model.requests).toHaveLength(1));
	for (let i = 1; i <= 101; i++) screen.send(`要求${i}\r`);
	screen.send("要求101\r");
	gate.release();
	await visible("任务结束 model_stop");
	screen.send("保留测试\n末行");
	screen.key("\x1b[A");
	screen.key("\x1b[A");
	await vi.waitFor(() => expect(lastEditorLine(screen.text)).toBe("要求101"));
	for (let i = 0; i < 103; i++) screen.key("\x1b[A");
	await vi.waitFor(() => expect(lastEditorLine(screen.text)).toBe("要求2"));
	for (let i = 0; i < 100; i++) screen.key("\x1b[B");
	screen.send("原\r");
	await visible("已收到草稿");
	screen.send("/exit\r");
	expect(await result).toBe(0);
	expect(model.requests.at(-1)?.messages.at(-1)?.content).toBe("保留原测试\n末行");
}, 15000);

it.each(["\x03\x03", "\x04"])("空闲时 Ctrl+C 清空，连续两次或空输入 Ctrl+D 退出 %j", async (quit) => {
	const { screen, model, visible, result } = await launch();
	screen.send("待清空\x04");
	await visible("待清空");
	screen.key("\x03");
	await vi.waitFor(() => expect(screen.text).not.toContain("待清空"));
	expect(screen.active).toBe(true);
	screen.send("/help\r重置连按\x03");
	await visible("FishCode 交互命令");
	expect(screen.text).not.toContain("重置连按");
	expect(screen.active).toBe(true);
	screen.send("a\x7f");
	screen.send(quit);
	expect(await result).toBe(0);
	expect(screen.active).toBe(false);
	expect(model.requests).toHaveLength(0);
});

it("生成中立即显示待应用补充，按接收顺序提交，应用后只保留一次正文", async () => {
	const gate = pause();
	const { screen, model, result, visible, entries } = await launch([
		async () => {
			await gate.wait;
			return answer("原答");
		},
		() => answer("最终回答"),
	]);
	try {
		screen.send("原始任务\r");
		await vi.waitFor(() => expect(model.requests).toHaveLength(1));
		screen.send("先读代码\r保留测试\r正在编辑");
		await visible("待应用：保留测试");
		expect(screen.text).toMatch(/待应用：先读代码[\s\S]*待应用：保留测试[\s\S]*正在编辑/);
		expect((await entries()).some((e) => e.type === "steer_queued")).toBe(false);
		gate.release();
		await visible("任务结束 model_stop");
		expect(screen.text).not.toContain("待应用");
		expect(screen.text.match(/先读代码|保留测试/g)).toEqual(["先读代码", "保留测试"]);
		expect(screen.text).toContain("你：保留测试");
		expect(screen.text).toContain("正在编辑");
		expect(model.requests[1]?.messages.slice(-2).map((m) => m.content)).toEqual(["先读代码", "保留测试"]);
		expect((await entries()).filter((e) => e.type === "steer_applied")).toHaveLength(2);
	} finally {
		gate.release();
		screen.send("\x15/exit\r");
		expect(await result).toBe(0);
	}
}, 12000);

it.each(["\x03", "/cancel\r"])(
	"取消 %j 后等收尾，保留新编辑和草稿，续接或重发各一次",
	async (cancel) => {
		const gate = pause();
		const { screen, model, visible, result, entries } = await launch([
			async () => {
				await gate.wait;
				return answer("已取消的回答");
			},
			() => answer("已处理"),
		]);
		try {
			screen.send("原任务\r");
			await vi.waitFor(() => expect(model.requests).toHaveLength(1));
			screen.send("/resume\r/model\r/effort off\r");
			await visible("请等待当前任务结束");
			if (cancel === "\x03") {
				screen.send("先接收\r");
				await visible("待应用：先接收");
			}
			screen.send(cancel);
			await visible("正在收尾");
			screen.send("拒收内容\r新编辑");
			await visible("未提交草稿：拒收内容");
			expect(screen.text).not.toMatch(/空闲|等待选择|已关闭思考/);
			expect(screen.text).toContain("新编辑");
			expect(model.requests).toHaveLength(1);
			gate.release();
			await visible("空闲");
			expect(screen.text).toContain("任务结束 cancelled");
			expect(screen.text).toContain("新编辑");
			expect((await entries()).at(-1)?.type).toBe("run_end");
			if (cancel === "\x03") screen.send("\x15/continue\r");
			else {
				screen.key("\x1b[A");
				screen.send("\r");
			}
			await visible("任务结束 model_stop");
			await vi.waitFor(() => expect(screen.text).not.toContain("未提交草稿"));
			const texts = model.requests[1]?.messages.map((m) => m.content);
			if (cancel === "\x03") expect(texts?.slice(-2)).toEqual(["先接收", "拒收内容"]);
			expect(texts?.filter((text) => text === "拒收内容")).toHaveLength(1);
			expect(screen.text.match(/你：拒收内容/g)).toHaveLength(1);
			if (cancel === "/cancel\r") expect(screen.text).toContain("新编辑");
			expect(
				(await entries()).filter((e) => e.type === "message_committed" && e.payload.message.content === "拒收内容"),
			).toHaveLength(1);
		} finally {
			gate.release();
			screen.send("\x15/exit\r");
			expect(await result).toBe(0);
		}
	},
	15000,
);

it("压缩失败保留原预算占用和摘要用量，查询不重试或冒充主请求", async () => {
	await mkdir(join(root, "state"));
	await writeFile(
		join(root, "state", "settings.json"),
		JSON.stringify({ model: { contextWindow: 16000, maxOutputTokens: 8000 }, context: { keepRecentTokens: 0 } }),
	);
	const { screen, visible, exit, model } = await launchTui(root, [
		() => answer("已完成", "长".repeat(13000)),
		() => ({
			...answer("无效摘要"),
			usage: { inputTokens: 8100, outputTokens: 3, totalTokens: 8103, cacheHitTokens: 0, cacheMissTokens: 8100 },
			usageIncomplete: false,
		}),
	]);
	try {
		screen.send("旧问题\r");
		await visible("任务结束 model_stop");
		screen.send("新问题\r");
		await visible("上下文压缩失败");
		await visible("任务结束 context_error");
		await visible("本次输入 8,100 · 输出 3 token");
		expect(screen.text).toContain("超预算");
		screen.send("/context\r");
		await visible("预计剩余上下文 0 / 5,952 token（0%）（超预算）");
		expect(screen.text).not.toContain("API 实测");
		expect(model.requests.map((request) => request.purpose)).toEqual(["agent", "summary"]);
	} finally {
		await exit();
	}
}, 15000);

it("压缩期间接收补充，写入检查点后仅在下一次主请求应用", async () => {
	await mkdir(join(root, "state"));
	await writeFile(
		join(root, "state", "settings.json"),
		JSON.stringify({
			model: { contextWindow: 16000, maxOutputTokens: 8000 },
			context: { keepRecentTokens: 0 },
		}),
	);
	const gate = pause();
	const main = pause();
	const { screen, model, visible, result, entries } = await launch([
		() => {
			const first = answer("第一轮回答");
			return { ...first, message: { ...first.message, reasoningContent: "长".repeat(13000) } };
		},
		async () => {
			await gate.wait;
			return {
				...answer(SUMMARY_SECTIONS.map(([title]) => `## ${title}\n无`).join("\n")),
				usage: { inputTokens: 8000, outputTokens: 50, totalTokens: 8050, cacheHitTokens: 0, cacheMissTokens: 8000 },
				usageIncomplete: false,
			};
		},
		async () => {
			await main.wait;
			return {
				...answer("压缩后完成"),
				usage: { inputTokens: 1600, outputTokens: 20, totalTokens: 1620, cacheHitTokens: 600, cacheMissTokens: 1000 },
				usageIncomplete: false,
			};
		},
	]);
	try {
		screen.send("旧问题\r");
		await visible("任务结束 model_stop");
		await visible("超预算");
		screen.send("新问题\r");
		await visible("正在压缩上下文");
		screen.send("保留接口\r");
		await visible("待应用：保留接口");
		gate.release();
		await visible("上下文压缩完成");
		await visible("本次输入 8,000 · 输出 50 token");
		expect(screen.text).not.toContain("超预算");
		main.release();
		await visible("压缩后完成");
		await visible("空闲");
		await visible("本次输入 9,600 · 输出 70 token");
		screen.send("/context\r");
		await visible("输入 1,600 token · 输出 20 token · 合计 1,620 token");
		expect(model.requests.map((r) => r.purpose)).toEqual(["agent", "summary", "agent"]);
		expect(model.requests[2]?.messages.slice(-2).map((m) => m.content)).toEqual(["新问题", "保留接口"]);
		expect(screen.text.match(/保留接口/g)).toHaveLength(1);
		expect(
			(await entries()).map((e) => e.type).filter((type) => type === "context_checkpoint" || type === "steer_applied"),
		).toEqual(["context_checkpoint", "steer_applied"]);
	} finally {
		gate.release();
		main.release();
		screen.send("/exit\r");
		expect(await result).toBe(0);
	}
}, 18000);

it.each(["正常结束", "/exit"])(
	"可控 Bash 执行中补充，%s 后保留文件并保存运行结果",
	async (action) => {
		const { screen, model, result, visible, entries } = await launch([
			() => {
				const first = answer("开始检查");
				const command = [
					process.platform === "win32" ? "cat /proc/$$/winpid > shell.pid" : "echo $$ > shell.pid",
					"printf done > edited.txt",
					"while [ ! -f release ] && (( SECONDS < 10 )); do sleep 0.05; done",
					"printf finished > completed.txt",
				].join("\n");
				return {
					...first,
					finishReason: "tool_calls",
					message: {
						...first.message,
						toolCalls: [
							{ toolName: "bash", toolCallId: "wait", argumentsJson: JSON.stringify({ command, timeout: 12 }) },
						],
					},
				};
			},
			() => answer("检查完成"),
		]);
		try {
			screen.send("运行检查\r");
			await vi.waitFor(async () => expect(await readFile(join(root, "edited.txt"), "utf8")).toBe("done"), {
				timeout: 6000,
			});
			screen.send("保留文件\r");
			await visible("待应用：保留文件");
			if (action !== "/exit") {
				await writeFile(join(root, "release"), "");
				await visible("任务结束 model_stop");
				expect(model.requests[1]?.messages.at(-1)?.content).toBe("保留文件");
				expect(screen.text.match(/保留文件/g)).toHaveLength(1);
			}
		} finally {
			screen.send("/exit\r");
			expect(await result).toBe(0);
		}
		expect(screen.active).toBe(false);
		const pid = Number(await readFile(join(root, "shell.pid"), "utf8"));
		expect(pid).toBeGreaterThan(1);
		expect(() => process.kill(pid, 0)).toThrowError(expect.objectContaining({ code: "ESRCH" }));
		expect(await readFile(join(root, "edited.txt"), "utf8")).toBe("done");
		if (action === "/exit")
			await expect(readFile(join(root, "completed.txt"))).rejects.toMatchObject({ code: "ENOENT" });
		else expect(await readFile(join(root, "completed.txt"), "utf8")).toBe("finished");
		const saved = await entries();
		expect(saved.at(-1)).toMatchObject({
			type: "run_end",
			payload: {
				result: {
					stopReason: action === "/exit" ? "cancelled" : "model_stop",
					toolResults: [{ details: { stopReason: action === "/exit" ? "cancelled" : null, logComplete: true } }],
					unappliedSteers: action === "/exit" ? [{ content: "保留文件" }] : [],
				},
			},
		});
		expect(saved.filter((e) => e.type === "steer_applied")).toHaveLength(action === "/exit" ? 0 : 1);
	},
	20000,
);

it("紧接补充的 Ctrl+C 仍按输入顺序处理，切换会话隔离草稿和历史", async () => {
	const gate = pause();
	const { screen, model, result, visible, id } = await launch([
		async () => {
			await gate.wait;
			return answer();
		},
		() => answer("另一会话的回答"),
	]);
	const store = new JsonlStore(join(root, "state"));
	const now = new Date().toISOString();
	await store.create({
		sessionId: "other",
		schemaVersion: 1,
		workspaceRoot: await realpath(root),
		createdAt: now,
		updatedAt: now,
	});
	try {
		screen.send("原问题\r");
		await vi.waitFor(() => expect(model.requests).toHaveLength(1));
		screen.send("应接收\r\x03原会话草稿\r");
		await visible("未提交草稿：原会话草稿");
		expect(screen.text).toContain("待应用：应接收");
		gate.release();
		await visible("空闲");
		screen.send("/resume\r");
		await visible("等待选择");
		screen.send("other\r");
		await visible("已打开会话 other");
		expect(screen.text).not.toContain("原会话草稿");
		screen.key("\x1b[A");
		screen.send("新问题\r");
		await visible("任务结束 model_stop");
		expect(model.requests[1]?.messages.at(-1)?.content).toBe("新问题");
		screen.send("/resume\r");
		await visible("等待选择");
		screen.send(`${id}\r`);
		await visible("未提交草稿：原会话草稿");
		screen.key("\x1b[A");
		await vi.waitFor(() => expect(lastEditorLine(screen.text)).toBe("原会话草稿"));
	} finally {
		gate.release();
		screen.send("\x15/exit\r");
		expect(await result).toBe(0);
	}
}, 15000);

it("长行折行时上下键先移动光标，修改调回的历史后保留新输入", async () => {
	const { screen, model, result, visible } = await launch([() => answer(), () => answer("收到修改")]);
	screen.send("旧问题\r");
	await visible("任务结束 model_stop");
	const long = "a".repeat(104);
	screen.key(`\x1b[200~${long}\x1b[201~`);
	await visible("aaaaa");
	screen.key("\x1b[A");
	screen.send("插入\r");
	await visible("收到修改");
	await visible("空闲");
	expect(model.requests[1]?.messages.at(-1)?.content).toBe(`aaaaa插入${"a".repeat(99)}`);
	screen.key("\x1b[A");
	screen.send("新后缀");
	screen.key("\x1b[B");
	await visible("新后缀");
	screen.send("\x03/exit\r");
	expect(await result).toBe(0);
}, 12000);

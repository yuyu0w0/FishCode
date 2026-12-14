import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runCli } from "../../src/cli/main.ts";
import type { ModelResponse } from "../../src/model/types.ts";
import { type ModelStep, ScriptedModel } from "../helpers/scripted-model.ts";
import { SimulatedTerminal } from "../helpers/simulated-terminal.ts";

let root: string;
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "fish-input-"));
});
afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

function answer(content = "已完成"): ModelResponse {
	return {
		message: {
			role: "assistant",
			messageId: crypto.randomUUID(),
			createdAt: new Date().toISOString(),
			content,
			reasoningContent: null,
			toolCalls: [],
		},
		finishReason: "stop",
		usage: { inputTokens: null, outputTokens: null, totalTokens: null, cacheHitTokens: null, cacheMissTokens: null },
		usageIncomplete: true,
	};
}

async function launch(steps: ModelStep[] = [() => answer()]) {
	const screen = new SimulatedTerminal();
	const model = new ScriptedModel(steps);
	const result = runCli([], {
		cwd: root,
		terminal: true,
		tuiTerminal: screen,
		model,
		input: new PassThrough(),
		env: { FISHCODE_HOME: join(root, "state"), DEEPSEEK_API_KEY: "offline-key" },
	});
	const visible = (text: string) => vi.waitFor(() => expect(screen.text).toContain(text), { timeout: 3000 });
	await visible("空闲");
	return { screen, model, visible, result };
}

it("多行粘贴可一次撤销，换行与缩进原样提交", async () => {
	const { screen, model, visible, result } = await launch();
	const code = "    函数() {\r\n\treturn 1;\r\n    }";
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

it("上下键在多行边界浏览最近 100 条输入，去除相邻重复并恢复草稿及光标", async () => {
	let resume = () => {};
	const gate = new Promise<void>((done) => {
		resume = done;
	});
	const { screen, model, visible, result } = await launch([
		async () => {
			await gate;
			return answer();
		},
		() => answer("已合并"),
		() => answer("已收到草稿"),
	]);
	screen.send("初始问题\r");
	await vi.waitFor(() => expect(model.requests).toHaveLength(1));
	for (let i = 1; i <= 101; i++) screen.send(`要求${i}\r`);
	screen.send("要求101\r");
	resume();
	await visible("任务结束 model_stop");
	screen.send("保留测试\n末行");
	screen.key("\x1b[A");
	screen.key("\x1b[A");
	await vi.waitFor(() => expect(screen.text.trimEnd().split("\n").at(-2)?.trim()).toBe("要求101"));
	for (let i = 0; i < 103; i++) screen.key("\x1b[A");
	await vi.waitFor(() => expect(screen.text.trimEnd().split("\n").at(-2)?.trim()).toBe("要求2"));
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
	screen.send("重置连按\x03");
	await vi.waitFor(() => expect(screen.text).not.toContain("重置连按"));
	expect(screen.active).toBe(true);
	screen.send("a\x7f");
	screen.send(quit);
	expect(await result).toBe(0);
	expect(screen.active).toBe(false);
	expect(model.requests).toHaveLength(0);
});

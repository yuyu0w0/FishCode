import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { answer, launchTui } from "../helpers/tui-cli.ts";

let root: string;
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "fish-tools-"));
});

it("超出预算时只有结束事件，未启动的写入不显示为已创建", async () => {
	await mkdir(join(root, "state"));
	await writeFile(join(root, "state/settings.json"), JSON.stringify({ run: { maxToolCalls: 0 } }));
	const { screen, visible, exit } = await launchTui(root, [batch(["write", { path: "absent", content: "secret" }])]);
	try {
		screen.send("写文件\r");
		await visible("任务结束");
		expect(screen.text).toContain("Write · 未启动 · 无副作用");
		expect(screen.text).not.toMatch(/执行中|secret/);
		await expect(readFile(join(root, "absent"))).rejects.toMatchObject({ code: "ENOENT" });
	} finally {
		await exit();
	}
});
afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

function batch(...calls: [string, object][]) {
	const response = answer("");
	const toolCalls = calls.map(([toolName, args], index) => ({
		toolCallId: String(index),
		toolName,
		argumentsJson: JSON.stringify(args),
	}));
	return () => ({ ...response, finishReason: "tool_calls" as const, message: { ...response.message, toolCalls } });
}

it("并行读取后按实际结果展示范围、新建行数和编辑差异，跨运行复用标识不会覆盖旧卡片", async () => {
	await writeFile(join(root, "one"), "skip\nfirst\nsecond\n");
	await writeFile(join(root, "two"), "offline-key\n");
	const { screen, visible, exit } = await launchTui(root, [
		batch(["read", { path: "one", offset: 2, limit: 10 }], ["read", { path: "two" }]),
		batch(
			["write", { path: "out", content: "before\nend\n" }],
			["edit", { path: "out", edits: [{ oldText: "before", newText: "after" }] }],
		),
		() => answer(),
		batch(["write", { path: "out", content: "should not appear" }]),
		() => answer("再次完成"),
	]);
	try {
		screen.send("检查\r");
		await visible("任务结束");
		screen.send("再试\r");
		await visible("再次完成");
		expect(screen.text).toContain("Read one · 成功 · 第 2–3 行");
		expect(screen.text).toContain("Read two · 成功 · 第 1–1 行");
		expect(screen.text).toContain("Write out · 成功 · 创建 2 行");
		expect(screen.text).toContain("Edit out · 成功");
		expect(screen.text).toContain("Write out · 失败 · 无副作用");
		expect(screen.output).not.toMatch(/offline-key|should not appear/);
		expect(await readFile(join(root, "out"), "utf8")).toBe("after\nend\n");
		screen.key("\x0f");
		await visible("-before");
		expect(screen.text).toContain("+after");
	} finally {
		await exit();
	}
});

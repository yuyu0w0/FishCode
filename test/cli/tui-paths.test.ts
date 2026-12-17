import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { pathCompletion } from "../../src/cli/path-completion.ts";
import { answer, launchTui } from "../helpers/tui-cli.ts";

let root: string;
let project: string;

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "fish-paths-"));
	project = join(root, "project");
	await mkdir(project);
});
afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

it("选中真实名称以 @ 开头的文件时插入显式当前目录前缀", async () => {
	await writeFile(join(project, "@entry.ts"), "");
	const { screen, model, visible, exit } = await launchTui(root, [() => answer()], ["--workspace", project]);
	try {
		screen.send("检查 @ent");
		await visible("→ @entry.ts");
		screen.key("\r");
		await visible("检查 @./@entry.ts");
		expect(model.requests).toHaveLength(0);
		screen.key("\r");
		await visible("任务结束");
		expect(model.requests[0]?.messages.at(-1)?.content).toBe("检查 @./@entry.ts");
	} finally {
		await exit();
	}
});

it("Tab 后立即 Esc 取消未返回的单项补全，不覆盖原文", async () => {
	await writeFile(join(project, "only.ts"), "");
	const { screen, model, visible, exit } = await launchTui(root, [() => answer()], ["--workspace", project]);
	try {
		screen.send("保留 on\t\x1b");
		await visible("保留 on");
		// 等待异步文件枚举有机会完成，再继续编辑。
		await new Promise((resolve) => setTimeout(resolve, 200));
		screen.send(" 原文\r");
		await visible("任务结束");
		expect(model.requests[0]?.messages.at(-1)?.content).toBe("保留 on 原文");
	} finally {
		await exit();
	}
});

it("@ 按名称模糊排序、限定目录、保留引用原文，跨重启不附带正文", async () => {
	for (const dir of ["lib", "src/深 层"]) {
		await mkdir(join(project, dir), { recursive: true });
		await writeFile(join(project, dir, "FastBuffer.ts"), "不自动附加");
	}
	await writeFile(join(project, "fb.ts"), "");
	await writeFile(join(project, "src/.gitignore"), "*.tmp\n");
	await writeFile(join(project, "src/fb.tmp"), "");
	const argv = ["--workspace", project];
	const { screen, model, visible, exit } = await launchTui(root, [() => answer()], argv);
	const id = screen.text.match(/已创建会话 (\S+)/u)?.[1];
	if (!id) throw new Error("未创建会话");
	const prompt = '请看 @"src/深 层/FastBuffer.ts" 保留 user@example.com';
	try {
		screen.send("请看 @fb");
		await visible("lib/FastBuffer.ts");
		expect(screen.text).toMatch(/→ fb.ts/);
		screen.resize(48, 16);
		await vi.waitFor(() => expect(screen.text.split("\n").slice(-16).join("\n")).toContain("→ fb.ts"));
		expect(screen.text).not.toContain("fb.tmp");
		screen.send("\x1b\x15请看 @src/fb");
		await visible("src/深 层/FastBuffer.ts");
		screen.resize(100, 30);
		await vi.waitFor(() => expect(screen.text).not.toContain("lib/FastBuffer.ts"));
		screen.send("\r 保留 user@example.com\r");
		await visible("任务结束");
		expect(model.requests[0]?.messages.at(-1)?.content).toBe(prompt);
		expect(JSON.stringify(model.requests)).not.toContain("不自动附加");
	} finally {
		await exit();
	}
	const reopened = await launchTui(root, [() => answer()], [...argv, "--session", id]);
	try {
		reopened.screen.send("继续\r");
		await reopened.visible("任务结束");
		expect(reopened.model.requests[0]?.messages.map((m) => m.content)).toContain(prompt);
	} finally {
		await reopened.exit();
	}
}, 15000);

it("父目录、越界链接、忽略目录和无匹配前缀均无候选", async () => {
	await writeFile(join(root, "forbidden.txt"), "");
	await symlink(root, join(project, "outside"), process.platform === "win32" ? "junction" : "dir");
	await mkdir(join(project, "hidden"));
	await writeFile(join(project, "hidden/forbidden.txt"), "");
	await writeFile(join(project, ".gitignore"), "hidden/\n");
	const provider = await pathCompletion(project, (value) => value);
	for (const prefix of ["../", "..\\", "outside/", "hidden/", "missing"]) {
		const matches = await provider.getSuggestions([prefix], 0, prefix.length, {
			force: true,
			signal: new AbortController().signal,
		});
		expect(matches?.items ?? []).toEqual([]);
	}
});

it("Tab 排除忽略项、元数据、依赖与越界链接，最多 20 项，Esc 后可继续编辑", async () => {
	await mkdir(join(project, ".git/info"), { recursive: true });
	await writeFile(join(project, ".git/info/exclude"), "local-only.txt\n");
	await writeFile(join(project, "local-only.txt"), "");
	await mkdir(join(project, "node_modules"));
	await symlink(root, join(project, "outside"), process.platform === "win32" ? "junction" : "dir");
	await writeFile(join(root, "forbidden.txt"), "");
	await writeFile(join(project, ".gitignore"), "*.tmp\n!keep.tmp\n");
	await writeFile(join(project, "hidden.tmp"), "");
	await writeFile(join(project, "keep.tmp"), "");
	for (let i = 0; i < 24; i++) await writeFile(join(project, `z${String(i).padStart(2, "0")}`), "");
	const { screen, model, visible, exit } = await launchTui(root, [() => answer()], ["--workspace", project]);
	try {
		screen.send("选择 \t");
		await visible("keep.tmp");
		expect(screen.text).not.toMatch(/hidden.tmp|node_modules|\.git\/|outside|local-only.txt/);
		screen.send("\x1bz\t");
		await visible("z19");
		expect(screen.text).not.toContain("z20");
		screen.resize(50, 13);
		const viewport = () => screen.text.split("\n").slice(-screen.rows).join("\n");
		await vi.waitFor(() => expect(viewport()).toContain("→ z00"));
		expect(viewport()).toContain("选择 z");
		screen.key("\x1b[A");
		await vi.waitFor(() => expect(viewport()).toContain("→ z19"));
		expect(viewport()).toContain("选择 z");
		expect(screen.cursorVisible).toBe(true);
		screen.resize(100, 30);
		screen.key("\x1b");
		await vi.waitFor(() => expect(screen.text).not.toContain("z19"));
		screen.send("继续\r");
		await visible("任务结束");
		expect(model.requests[0]?.messages.at(-1)?.content).toBe("选择 z继续");
	} finally {
		await exit();
	}
});

it("指定工作区内 Tab 逐层选择中文空格目录，保留两侧文本并继续编辑", async () => {
	await mkdir(join(project, "目录 一"));
	await mkdir(join(project, "目录 二"));
	await writeFile(join(project, "目录 二", "文件 甲.ts"), "");
	await writeFile(join(project, "目录 二", "文件 乙.ts"), "");
	await writeFile(join(root, "目录 外.ts"), "");
	const { screen, model, visible, exit } = await launchTui(root, [() => answer()], ["--workspace", project]);
	try {
		screen.send(" 后文\x01请看 目\t");
		await visible("目录 一/");
		expect(screen.text).not.toContain("目录 外");
		screen.key("\x1b[B");
		screen.send("\r文\t");
		await visible("文件 甲.ts");
		expect(model.requests).toHaveLength(0);
		screen.key("\t");
		screen.send(" 保留\r");
		await visible("任务结束");
		expect(model.requests[0]?.messages.at(-1)?.content).toBe('请看 "目录 二/文件 乙.ts" 保留 后文');
	} finally {
		await exit();
	}
});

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
	await mkdir(join(project, ".git"));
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
		expect(screen.text).not.toMatch(/hidden.tmp|node_modules|\.git\/|outside/);
		screen.send("\x1bz\t");
		await visible("z19");
		expect(screen.text).not.toContain("z20");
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

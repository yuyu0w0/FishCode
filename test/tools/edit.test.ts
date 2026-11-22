import { copyFile, mkdir, mkdtemp, open, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { applyPatch } from "diff";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFileAccess } from "../../src/platform/file-access.ts";
import { FileQueue } from "../../src/platform/file-queue.ts";
import { createWorkspace, type Workspace } from "../../src/platform/workspace.ts";
import { runToolCall } from "../../src/tool-runtime/prepare-call.ts";
import { ToolRegistry } from "../../src/tool-runtime/registry.ts";
import { createEditTool } from "../../src/tools/edit.ts";

let root: string;
let workspace: Workspace;

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "fishcode-edit-"));
	workspace = await createWorkspace(root);
});

afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

function setup(options?: Parameters<typeof createEditTool>[1]) {
	const registry = new ToolRegistry();
	registry.register(createEditTool(workspace, options));
	return registry;
}

function edit(registry: ToolRegistry, args: unknown, signal = new AbortController().signal) {
	return runToolCall(
		registry,
		{ toolCallId: "edit-1", toolName: "edit", argumentsJson: JSON.stringify(args) },
		{
			workspaceRoot: root,
			sessionId: "test-session",
			runId: "test-run",
			signal,
		},
	);
}

function latch() {
	let release = () => {};
	const promise = new Promise<void>((resolve) => {
		release = resolve;
	});
	return { promise, release };
}

describe("edit", () => {
	it("按原始坐标替换多处文本，只提交一次，并返回可应用的差异", async () => {
		const path = "text.txt";
		const original = "alpha\nbeta\ngamma\n";
		await writeFile(join(root, path), original);
		const commit = vi.fn(rename);
		const registry = setup({ files: createFileAccess(workspace, { rename: commit }) });
		expect(registry.get("edit")).toMatchObject({ executionMode: "sequential", readOnly: false });
		const result = await edit(registry, {
			path,
			edits: [
				{ oldText: "alpha", newText: "alpha long" },
				{ oldText: "gamma\n", newText: "" },
			],
		});
		const actual = await readFile(join(root, path), "utf8");
		expect(result).toMatchObject({
			status: "success",
			sideEffectStatus: "applied",
			details: { path, changed: true, editCount: 2 },
		});
		expect(actual).toBe("alpha long\nbeta\n");
		expect(commit).toHaveBeenCalledTimes(1);
		expect(applyPatch(original, String(result.details?.diff))).toBe(actual);
		expect(await readdir(root)).toEqual([path]);
	});

	it.each([
		{ original: "first / second", replacement: "absent", reason: "no_match" },
		{ original: "first / second / second", replacement: "second", reason: "multiple_matches" },
		{ original: "first / aaa", replacement: "aa", reason: "multiple_matches" },
		{ original: "first / second", replacement: "rst / sec", reason: "overlap" },
		{ original: "first / second", replacement: "inserted", reason: "no_match" },
	])("拒绝无效匹配 $reason 并保持原文件", async ({ original, replacement, reason }) => {
		const path = "text.txt";
		await writeFile(join(root, path), original);
		const result = await edit(setup(), {
			path,
			edits: [
				{ oldText: "first", newText: "inserted" },
				{ oldText: replacement, newText: "updated" },
			],
		});
		expect(result).toMatchObject({ status: "error", sideEffectStatus: "none", details: { reason } });
		expect(await readFile(join(root, path), "utf8")).toBe(original);
		expect(await readdir(root)).toEqual([path]);
	});

	it.each([[], [{ oldText: "", newText: "x" }]])("拒绝空编辑列表和空 oldText %#", async (...entries) => {
		const result = await edit(setup(), { path: "text.txt", edits: entries });
		expect(result).toMatchObject({
			status: "error",
			startedAt: null,
			sideEffectStatus: "none",
			details: { stage: "validation" },
		});
		expect(await readdir(root)).toEqual([]);
	});

	it("以 LF 参数编辑带 BOM 的 CRLF 文件，保留原编码和换行", async () => {
		const path = "windows.txt";
		const original = "\uFEFF第一行\r\n第二行\r\n第三行\r\n";
		await writeFile(join(root, path), original);
		const result = await edit(setup(), { path, edits: [{ oldText: "第一行\n第二行", newText: "新首行\n新次行" }] });
		expect(result.status).toBe("success");
		const actual = await readFile(join(root, path), "utf8");
		expect(actual).toBe("\uFEFF新首行\r\n新次行\r\n第三行\r\n");
		expect(applyPatch(original, String(result.details?.diff))).toBe(actual);
	});

	it("保留混合换行的未改动区域", async () => {
		const path = "mixed.txt";
		await writeFile(join(root, path), "甲\n乙\r\n丙\r\n丁\n");
		const result = await edit(setup(), { path, edits: [{ oldText: "乙\n丙", newText: "一\n二\n三" }] });
		expect(result.status).toBe("success");
		expect(await readFile(join(root, path), "utf8")).toBe("甲\n一\r\n二\r\n三\r\n丁\n");
	});

	it("替换前后只有换行表示不同时，保留混合换行原文", async () => {
		const path = "mixed.txt";
		const original = "甲\n乙\r\n丙";
		await writeFile(join(root, path), original);
		const commit = vi.fn(rename);
		const registry = setup({ files: createFileAccess(workspace, { rename: commit }) });
		const result = await edit(registry, {
			path,
			edits: [{ oldText: original, newText: "甲\n乙\n丙" }],
		});
		expect(result).toMatchObject({
			status: "success",
			sideEffectStatus: "none",
			details: { changed: false, diff: "" },
		});
		expect(await readFile(join(root, path), "utf8")).toBe(original);
		expect(commit).not.toHaveBeenCalled();
	});

	it("相同文件的别名共享队列，后一项看到提交后的快照", async () => {
		const folder = join(root, "real");
		await mkdir(folder);
		await symlink(folder, join(root, "alias"), process.platform === "win32" ? "junction" : "dir");
		await writeFile(join(folder, "target.txt"), "initial");
		const reached = latch();
		const unblock = latch();
		const queue = new FileQueue();
		const queued = vi.spyOn(queue, "run");
		const files = createFileAccess(workspace, {
			async rename(from, to) {
				reached.release();
				await unblock.promise;
				await rename(from, to);
			},
		});
		const registry = setup({ queue, files });
		const first = edit(registry, { path: "real/target.txt", edits: [{ oldText: "initial", newText: "version one" }] });
		await Promise.race([reached.promise, first]);
		const second = edit(registry, {
			path: "alias/target.txt",
			edits: [{ oldText: "version one", newText: "version two" }],
		});
		try {
			await expect.poll(() => queued.mock.calls.length).toBe(2);
		} finally {
			unblock.release();
			await Promise.all([first, second]);
		}
		expect((await first).status).toBe("success");
		expect((await second).status).toBe("success");
		expect(await readFile(join(folder, "target.txt"), "utf8")).toBe("version two");
	});

	it("提交前发现外部修改时保留较新的文件", async () => {
		const path = "text.txt";
		const absolute = join(root, path);
		await writeFile(absolute, "original");
		const files = createFileAccess(workspace, {
			async open(target, flags, mode) {
				const file = await open(target, flags, mode);
				if (flags === "wx") await writeFile(absolute, "newer external data");
				return file;
			},
		});
		const result = await edit(setup({ files }), { path, edits: [{ oldText: "original", newText: "stale" }] });
		expect(result).toMatchObject({ status: "error", sideEffectStatus: "none", details: { reason: "target_changed" } });
		expect(await readFile(absolute, "utf8")).toBe("newer external data");
		expect(await readdir(root)).toEqual([path]);
	});

	it("受控替换失败会返回错误并清理同目录临时文件", async () => {
		const path = "text.txt";
		await writeFile(join(root, path), "original");
		const files = createFileAccess(workspace, {
			async rename() {
				throw new Error("模拟替换失败");
			},
		});
		const result = await edit(setup({ files }), { path, edits: [{ oldText: "original", newText: "updated" }] });
		expect(result).toMatchObject({ status: "error", sideEffectStatus: "none" });
		expect(result.content).toContain("模拟替换失败");
		expect(await readdir(root)).toEqual([path]);
		expect(await readFile(join(root, path), "utf8")).toBe("original");
	});

	it("临时文件清理失败时保留现场并报告副作用未知", async () => {
		const path = "text.txt";
		await writeFile(join(root, path), "original");
		const files = createFileAccess(workspace, {
			async rename() {
				throw new Error("模拟替换失败");
			},
			async unlink() {
				throw new Error("模拟清理失败");
			},
		});
		const result = await edit(setup({ files }), { path, edits: [{ oldText: "original", newText: "updated" }] });
		expect(result).toMatchObject({
			status: "unknown",
			sideEffectStatus: "unknown",
			details: { reason: "cleanup_failed" },
		});
		expect(await readdir(root)).toHaveLength(2);
		expect(await readFile(join(root, path), "utf8")).toBe("original");
	});

	it.each(["before", "after"])("正确记录提交 %s 发生的取消", async (when) => {
		const path = "text.txt";
		const controller = new AbortController();
		await writeFile(join(root, path), "original");
		const files = createFileAccess(workspace, {
			async open(target, flags, mode) {
				const file = await open(target, flags, mode);
				if (when === "before" && flags === "wx") controller.abort();
				return file;
			},
			async rename(from, to) {
				await rename(from, to);
				if (when === "after") controller.abort();
			},
		});
		const result = await edit(
			setup({ files }),
			{ path, edits: [{ oldText: "original", newText: "updated" }] },
			controller.signal,
		);
		expect(result).toMatchObject(
			when === "before"
				? { status: "cancelled", sideEffectStatus: "none" }
				: { status: "success", sideEffectStatus: "applied" },
		);
		expect(await readFile(join(root, path), "utf8")).toBe(when === "before" ? "original" : "updated");
		expect(await readdir(root)).toEqual([path]);
	});

	it("拒绝未授权路径和非 UTF-8 内容", async () => {
		await writeFile(join(root, "binary.txt"), Buffer.from([0xff, 0xfe]));
		const registry = setup();
		const edits = [{ oldText: "a", newText: "b" }];
		expect(await edit(registry, { path: "../outside.txt", edits })).toMatchObject({
			status: "error",
			sideEffectStatus: "none",
			details: { reason: "outside_workspace" },
		});
		expect(await edit(registry, { path: "binary.txt", edits })).toMatchObject({
			status: "error",
			sideEffectStatus: "none",
			details: { reason: "not_text" },
		});
	});

	it("在 GUIDE_AIR_001.md 副本同时修改版本和小节标题，差异可重放", async () => {
		const fixture = fileURLToPath(new URL("../fixtures/read/GUIDE_AIR_001.md", import.meta.url));
		const path = "GUIDE_AIR_001.md";
		const target = join(root, path);
		const original = await readFile(fixture, "utf8");
		await copyFile(fixture, target);
		const result = await edit(setup(), {
			path,
			edits: [
				{ oldText: "version: v1.0", newText: "version: v1.1" },
				{ oldText: "## 四、选购避坑", newText: "## 四、选购注意事项" },
			],
		});
		expect(result).toMatchObject({
			status: "success",
			sideEffectStatus: "applied",
			details: { changed: true, editCount: 2 },
		});
		const actual = await readFile(target, "utf8");
		expect(actual).toContain("version: v1.1");
		expect(actual).toContain("## 四、选购注意事项");
		expect(actual).not.toContain("version: v1.0");
		expect(actual).not.toContain("## 四、选购避坑");
		const diff = String(result.details?.diff);
		expect(diff).toContain("-version: v1.0");
		expect(diff).toContain("+## 四、选购注意事项");
		expect(applyPatch(original, diff)).toBe(actual);
		expect(await readFile(fixture, "utf8")).toBe(original);
	});
});

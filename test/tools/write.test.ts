import { mkdir, mkdtemp, open, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFileAccess } from "../../src/platform/file-access.ts";
import { createWorkspace, type Workspace } from "../../src/platform/workspace.ts";
import { runToolCall } from "../../src/tool-runtime/prepare-call.ts";
import { ToolRegistry } from "../../src/tool-runtime/registry.ts";
import { createBuiltinToolRegistry } from "../../src/tools/index.ts";
import { createWriteTool } from "../../src/tools/write.ts";

let root: string;
let workspace: Workspace;

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "fishcode-write-"));
	workspace = await createWorkspace(root);
});

afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

function setup(options?: Parameters<typeof createWriteTool>[1]) {
	const registry = new ToolRegistry();
	registry.register(createWriteTool(workspace, options));
	return registry;
}

function invoke(registry: ToolRegistry, toolName: string, args: unknown, signal = new AbortController().signal) {
	return runToolCall(
		registry,
		{ toolCallId: "write-test", toolName, argumentsJson: JSON.stringify(args) },
		{
			sessionId: "test-session",
			runId: "test-run",
			workspaceRoot: root,
			signal,
		},
	);
}

describe("write", () => {
	it("通过内置工具创建 test/fixtures/write/test.md 并用 read 核对 UTF-8 内容", async () => {
		const registry = createBuiltinToolRegistry(workspace);
		const path = "test/fixtures/write/test.md";
		const text = "# FishCode Write 测试\n\n这个文件由 M3-W Write 工具创建。\n";
		const result = await invoke(registry, "write", { path, content: text });
		expect(result).toMatchObject({
			status: "success",
			sideEffectStatus: "applied",
			details: {
				path,
				operation: "create",
				fileCreated: true,
				parentsCreated: true,
				bytesWritten: Buffer.byteLength(text),
			},
		});
		expect(await readFile(join(root, path), "utf8")).toBe(text);
		const loaded = await invoke(registry, "read", { path });
		expect(loaded.status).toBe("success");
		expect(loaded.content).toContain(text);
	});

	it.each([{}, { overwrite: false }])("保留已存在的文件 %j", async (args) => {
		await writeFile(join(root, "test.md"), "original");
		const result = await invoke(setup(), "write", { path: "test.md", content: "replacement", ...args });
		expect(result).toMatchObject({ status: "error", sideEffectStatus: "none", details: { reason: "file_exists" } });
		expect(await readFile(join(root, "test.md"), "utf8")).toBe("original");
		expect(await readdir(root)).toEqual(["test.md"]);
	});

	it("显式覆盖通过同目录临时文件完整替换目标", async () => {
		const target = join(root, "test.md");
		await writeFile(target, "original");
		const commit = vi.fn(async (from, to) => {
			expect(dirname(String(from))).toBe(dirname(String(to)));
			expect(await readFile(to, "utf8")).toBe("original");
			await rename(from, to);
		});
		const registry = setup({ files: createFileAccess(workspace, { rename: commit }) });
		const result = await invoke(registry, "write", { path: "test.md", content: "新内容\r\n", overwrite: true });
		expect(result).toMatchObject({
			status: "success",
			sideEffectStatus: "applied",
			details: { operation: "overwrite", fileCreated: false },
		});
		expect(commit).toHaveBeenCalledTimes(1);
		expect(await readFile(target, "utf8")).toBe("新内容\r\n");
		expect(await readdir(root)).toEqual(["test.md"]);
	});

	it("overwrite=true 也可创建不存在的空文件", async () => {
		const result = await invoke(setup(), "write", { path: "empty.md", content: "", overwrite: true });
		expect(result).toMatchObject({ status: "success", details: { operation: "create", bytesWritten: 0 } });
		expect(await readFile(join(root, "empty.md"), "utf8")).toBe("");
	});

	it("目标在检查后由别的调用创建时，排他打开保持现有内容", async () => {
		const target = join(root, "test.md");
		const files = createFileAccess(workspace, {
			async open(path, flags, mode) {
				if (flags === "wx") await writeFile(target, "concurrent writer", { flag: "wx" });
				return open(path, flags, mode);
			},
		});
		const result = await invoke(setup({ files }), "write", { path: "test.md", content: "ours" });
		expect(result).toMatchObject({ status: "error", sideEffectStatus: "none", details: { reason: "file_exists" } });
		expect(await readFile(target, "utf8")).toBe("concurrent writer");
	});

	it("创建后写入失败时保留文件副作用，不声称没有执行", async () => {
		const files = createFileAccess(workspace, {
			async open(path, flags, mode) {
				const file = await open(path, flags, mode);
				const write = file.writeFile.bind(file);
				file.writeFile = async () => {
					await write("partial");
					throw new Error("模拟写入失败");
				};
				return file;
			},
		});
		const result = await invoke(setup({ files }), "write", { path: "test.md", content: "complete" });
		expect(result).toMatchObject({
			status: "error",
			sideEffectStatus: "applied",
			details: { operation: "create", fileCreated: true, bytesWritten: null, stage: "write" },
		});
		expect(result.content).toContain("模拟写入失败");
		expect(await readFile(join(root, "test.md"), "utf8")).toBe("partial");
	});

	it("父目录已创建但打开文件失败时，仍然报告已产生副作用", async () => {
		const files = createFileAccess(workspace, {
			async open() {
				throw new Error("模拟打开失败");
			},
		});
		const result = await invoke(setup({ files }), "write", { path: "nested/test.md", content: "data" });
		expect(result).toMatchObject({
			status: "error",
			sideEffectStatus: "applied",
			details: { parentsCreated: true, fileCreated: false, stage: "open" },
		});
		expect(await readdir(join(root, "nested"))).toEqual([]);
	});

	it("新文件创建后取消会保留空文件，结果记录已产生副作用", async () => {
		const controller = new AbortController();
		const files = createFileAccess(workspace, {
			async open(path, flags, mode) {
				const file = await open(path, flags, mode);
				controller.abort();
				return file;
			},
		});
		const result = await invoke(setup({ files }), "write", { path: "test.md", content: "data" }, controller.signal);
		expect(result).toMatchObject({ status: "cancelled", sideEffectStatus: "applied", details: { fileCreated: true } });
		expect(await readFile(join(root, "test.md"), "utf8")).toBe("");
	});

	it("显式覆盖提交失败时保留原文件和错误信息", async () => {
		const target = join(root, "test.md");
		await writeFile(target, "original");
		const files = createFileAccess(workspace, {
			async rename() {
				throw new Error("模拟提交失败");
			},
		});
		const result = await invoke(setup({ files }), "write", { path: "test.md", content: "data", overwrite: true });
		expect(result).toMatchObject({ status: "error", sideEffectStatus: "none", details: { stage: "replace" } });
		expect(result.content).toContain("模拟提交失败");
		expect(await readFile(target, "utf8")).toBe("original");
		expect(await readdir(root)).toEqual(["test.md"]);
	});

	it("拒绝目录、越界路径和指向外部的目录链接，不在外部创建父目录", async () => {
		const inside = join(root, "inside");
		const outside = join(root, "outside");
		await mkdir(inside);
		await mkdir(outside);
		workspace = await createWorkspace(inside);
		await symlink(outside, join(inside, "external"), process.platform === "win32" ? "junction" : "dir");
		const registry = setup();
		for (const [path, reason] of [
			[".", "not_file"],
			["../outside/extra/test.md", "outside_workspace"],
			["external/extra/test.md", "outside_workspace"],
		]) {
			const result = await invoke(registry, "write", { path, content: "data", overwrite: true });
			expect(result).toMatchObject({ status: "error", sideEffectStatus: "none", details: { reason } });
		}
		expect(await readdir(outside)).toEqual([]);
	});

	it.each([{ path: "", content: "" }, { path: "test.md" }, { path: "test.md", content: "", overwrite: "true" }])(
		"非法参数在执行前被拒绝 %j",
		async (args) => {
			const result = await invoke(setup(), "write", args);
			expect(result).toMatchObject({ status: "error", startedAt: null, sideEffectStatus: "none" });
			expect(await readdir(root)).toEqual([]);
		},
	);
});

it("只注册四个内置工具，仅 read 可并行且只读", () => {
	const registry = createBuiltinToolRegistry(workspace);
	expect(registry.getModelTools().map(({ toolName }) => toolName)).toEqual(["read", "bash", "edit", "write"]);
	expect(registry.get("read")).toMatchObject({ readOnly: true, executionMode: "parallel" });
	for (const name of ["bash", "edit", "write"]) {
		expect(registry.get(name)).toMatchObject({ readOnly: false, executionMode: "sequential" });
	}
});

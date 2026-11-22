import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFileAccess } from "../../src/platform/file-access.ts";
import { createWorkspace } from "../../src/platform/workspace.ts";
import { runToolCall } from "../../src/tool-runtime/prepare-call.ts";
import { ToolRegistry } from "../../src/tool-runtime/registry.ts";
import { createReadTool } from "../../src/tools/read.ts";

let root: string;

function registered(tool: ReturnType<typeof createReadTool>) {
	const registry = new ToolRegistry();
	registry.register(tool);
	return registry;
}

function read(registry: ToolRegistry, args: unknown, workspaceRoot = root, signal = new AbortController().signal) {
	return runToolCall(
		registry,
		{ toolCallId: "read-1", toolName: "read", argumentsJson: JSON.stringify(args) },
		{
			workspaceRoot,
			sessionId: "test-session",
			runId: "test-run",
			signal,
		},
	);
}

async function localRead(rootPath: string) {
	return registered(createReadTool(createFileAccess(await createWorkspace(rootPath))));
}

describe("read", () => {
	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), "fishcode-read-"));
	});

	afterEach(async () => {
		await rm(root, { recursive: true, force: true });
	});

	it("按 1 起始的行号读取 CRLF 文本并返回下一页位置", async () => {
		await writeFile(join(root, "lines.txt"), "\uFEFF第一行\r\n第二行\r\n第三行\r\n第四行\r\n第五行");
		const registry = await localRead(root);
		expect(registry.get("read")).toMatchObject({ readOnly: true, executionMode: "parallel" });

		const result = await read(registry, { path: "lines.txt", offset: 3, limit: 2 });
		expect(result).toMatchObject({
			status: "success",
			sideEffectStatus: "none",
			details: { path: "lines.txt", startLine: 3, endLine: 4, truncated: true, nextOffset: 5 },
		});
		expect(result.content).toContain("第三行\r\n第四行\r\n");
		expect(result.content).not.toContain("第五行");
		expect(result.content).toContain("offset=5");

		const last = await read(registry, { path: "lines.txt", offset: result.details?.nextOffset });
		expect(last).toMatchObject({
			status: "success",
			details: { startLine: 5, endLine: 5, nextOffset: null, truncated: false },
		});
		expect(last.content).toContain("第五行");
	});

	it("默认从第 1 行读取且最多返回 200 行", async () => {
		await writeFile(join(root, "many.txt"), Array.from({ length: 201 }, (_, i) => `line ${i + 1}\n`).join(""));
		const result = await read(await localRead(root), { path: "many.txt" });
		expect(result).toMatchObject({ status: "success", details: { startLine: 1, endLine: 200, nextOffset: 201 } });
		expect(result.content).toContain("line 200\n");
		expect(result.content).not.toContain("line 201\n");
	});

	it("同时遵守字节限额并在完整行处提供续读位置", async () => {
		await writeFile(join(root, "bytes.txt"), "甲\n乙乙\n丙");
		const files = createFileAccess(await createWorkspace(root));
		const result = await read(registered(createReadTool(files, { readMaxOutputBytes: 8 })), { path: "bytes.txt" });
		expect(result).toMatchObject({
			status: "success",
			details: { endLine: 1, nextOffset: 2, textBytes: 4, truncated: true },
		});
		expect(result.content).toContain("甲\n");
		expect(result.content).not.toContain("乙");
	});

	it("超长单行保留完整 UTF-8 字符，避免提供会跳过半行的续读位置", async () => {
		await writeFile(join(root, "long.txt"), "中文🙂\n下一行");
		const files = createFileAccess(await createWorkspace(root));
		const result = await read(registered(createReadTool(files, { readMaxOutputBytes: 8 })), { path: "long.txt" });
		expect(result).toMatchObject({
			status: "success",
			details: { startLine: 1, endLine: 1, nextOffset: null, textBytes: 6, truncated: true },
		});
		expect(result.content).toContain("中文");
		expect(result.content).not.toMatch(/🙂|\uFFFD|offset=/);
	});

	it("对大文件达到输出上限后停止 I/O，并关闭句柄", async () => {
		await writeFile(join(root, "large.txt"), "a".repeat(256 * 1024));
		const files = createFileAccess(await createWorkspace(root));
		let consumed = 0;
		let closed = false;
		const registry = registered(
			createReadTool({
				async openRead(path, signal) {
					const file = await files.openRead(path, signal);
					return {
						async read(buffer) {
							const result = await file.read(buffer);
							consumed += result.bytesRead;
							return result;
						},
						async close() {
							await file.close();
							closed = true;
						},
					};
				},
			}),
		);
		const result = await read(registry, { path: "large.txt" });
		expect(result).toMatchObject({
			status: "success",
			details: { textBytes: 32768, truncated: true, nextOffset: null },
		});
		expect(consumed).toBeLessThanOrEqual(64 * 1024);
		expect(closed).toBe(true);
	});

	it("正确解码跨块的 BOM、中文和 CRLF", async () => {
		const chunks = [...Buffer.from("\uFEFF甲\r\n乙", "utf8")];
		const registry = registered(
			createReadTool({
				async openRead() {
					return {
						async read(buffer) {
							const next = chunks.shift();
							if (next === undefined) return { bytesRead: 0 };
							buffer[0] = next;
							return { bytesRead: 1 };
						},
						async close() {},
					};
				},
			}),
		);
		const result = await read(registry, { path: "split.txt" });
		expect(result).toMatchObject({ status: "success", details: { startLine: 1, endLine: 2, truncated: false } });
		expect(result.content).toContain("甲\r\n乙");
		expect(result.content).not.toContain("\uFEFF");
	});

	it("空文件正常返回，且不生成虚假行号", async () => {
		await writeFile(join(root, "empty.txt"), "");
		const result = await read(await localRead(root), { path: "empty.txt" });
		expect(result).toMatchObject({
			status: "success",
			sideEffectStatus: "none",
			details: { startLine: null, endLine: null, nextOffset: null, textBytes: 0, truncated: false },
		});
		expect(result.content).toContain("空文件");
	});

	it("偏移越界时不会把末尾换行误算成新的一行", async () => {
		await writeFile(join(root, "short.txt"), "第一\n第二\n");
		const result = await read(await localRead(root), { path: "short.txt", offset: 3 });
		expect(result).toMatchObject({
			status: "error",
			sideEffectStatus: "none",
			details: { reason: "offset_out_of_range" },
		});
		expect(result.content).not.toContain("第二");
	});

	it.each([{ offset: 0 }, { offset: 1.5 }, { limit: -1 }, { limit: "2" }])("拒绝不合法的行参数 %j", async (args) => {
		const result = await read(await localRead(root), { path: "never-open.txt", ...args });
		expect(result).toMatchObject({
			status: "error",
			startedAt: null,
			sideEffectStatus: "none",
			details: { stage: "validation" },
		});
	});

	it.each([
		[0xff, 0xfe],
		[0x61, 0x00, 0x62],
	])("拒绝二进制或非法 UTF-8", async (...bytes) => {
		await writeFile(join(root, "binary.dat"), Buffer.from(bytes));
		const result = await read(await localRead(root), { path: "binary.dat" });
		expect(result).toMatchObject({ status: "error", sideEffectStatus: "none", details: { reason: "not_text" } });
	});

	it("拒绝工作区外的路径", async () => {
		const result = await read(await localRead(root), { path: "../outside.txt" });
		expect(result).toMatchObject({
			status: "error",
			sideEffectStatus: "none",
			details: { reason: "outside_workspace" },
		});
	});

	it("读取权限异常报告 error/none", async () => {
		const denied = Object.assign(new Error("模拟读取权限不足"), { code: "EACCES" });
		const registry = registered(
			createReadTool({
				async openRead() {
					throw denied;
				},
			}),
		);
		const result = await read(registry, { path: "denied.txt" });
		expect(result).toMatchObject({ status: "error", sideEffectStatus: "none", error: { code: "tool_error" } });
		expect(result.content).toContain("模拟读取权限不足");
	});

	it("读取过程中取消会等待关闭文件，且不返回部分正文", async () => {
		const controller = new AbortController();
		let closed = false;
		let reads = 0;
		const registry = registered(
			createReadTool({
				async openRead() {
					return {
						async read(buffer) {
							reads++;
							controller.abort();
							return { bytesRead: buffer.write("未完成正文") };
						},
						async close() {
							await new Promise((resolve) => setImmediate(resolve));
							closed = true;
						},
					};
				},
			}),
		);
		const result = await read(registry, { path: "cancel.txt" }, root, controller.signal);
		expect(result).toMatchObject({ status: "cancelled", sideEffectStatus: "none", error: { code: "cancelled" } });
		expect(result.content).not.toContain("未完成正文");
		expect(reads).toBe(1);
		expect(closed).toBe(true);
	});
});

it("示例文档 GUIDE_AIR_001.md 返回中文标题和正确的续读行号", async () => {
	const workspaceRoot = fileURLToPath(new URL("../../", import.meta.url));
	const registry = await localRead(workspaceRoot);
	const path = "test/fixtures/read/GUIDE_AIR_001.md";
	const result = await read(registry, { path, offset: 3, limit: 2 }, workspaceRoot);
	expect(result).toMatchObject({
		status: "success",
		details: { path, startLine: 3, endLine: 4, truncated: true, nextOffset: 5 },
	});
	expect(result.content.replaceAll("\r\n", "\n")).toContain("doc_type: buying_guide\ntitle: 不同房间面积净化器选购\n");

	const next = await read(registry, { path, offset: result.details?.nextOffset, limit: 1 }, workspaceRoot);
	expect(next).toMatchObject({ status: "success", details: { startLine: 5, endLine: 5, nextOffset: 6 } });
	expect(next.content).toContain("version: v1.0");
});

it("读取并输出 GUIDE_AIR_001.md 第 40 到 50 行", async () => {
	const workspaceRoot = fileURLToPath(new URL("../../", import.meta.url));
	const registry = await localRead(workspaceRoot);
	const path = "test/fixtures/read/GUIDE_AIR_001.md";
	const result = await read(registry, { path, offset: 40, limit: 11 }, workspaceRoot);

	expect(result).toMatchObject({
		status: "success",
		details: { path, startLine: 40, endLine: 50, truncated: true, nextOffset: 51 },
	});
	const expectedLines = [
		"|---|---|---|---|",
		"| 米家空气净化器 4 Lite | 颗粒物 CADR 360m³/h，适用 25-43m²，价格更低、体积更小 | 699 元 | 卧室、书房、小客厅 |",
		"| 米家空气净化器 4 | 颗粒物 CADR 400m³/h，适用 28-48m²，甲醛 CADR 150m³/h，配置均衡 | 899 元 | 中等客厅、主卧 |",
		"| 米家空气净化器 4 Pro | 颗粒物 CADR 500m³/h，适用 35-60m²，甲醛 CADR 185m³/h，适合大空间 | 1499 元 | 大客厅、开放式空间 |",
		"",
		"## 四、选购避坑",
		"",
		"- 小房间不一定需要 Pro。若房间只有 15-20m²，4 Pro 的体积和最大风量偏大，4 Lite 更合适。",
		"- 大客厅不建议选择 Lite。机器会长时间高负荷运行，净化速度和噪音表现都不理想。",
		"- “除甲醛”不能只看宣传词，应看甲醛 CADR。4 Pro 高于 4，4 高于 4 Lite。",
		"- 滤芯不能按外观混用。4 Lite、4、4 Pro 的滤芯尺寸不同，购买时需核对型号。",
	];
	const content = result.content.replaceAll("\r\n", "\n");
	expect(content).toContain(`${expectedLines.join("\n")}\n`);
	expect(content).not.toContain("| 推荐型号 | 推荐理由 | 价格区间 | 适合人群 |");
	expect(content).not.toContain("空气净化器不能替代通风");
	console.log(result.content);
});

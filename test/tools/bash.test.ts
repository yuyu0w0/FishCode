import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runProcess } from "../../src/platform/process-runner.ts";
import { createWorkspace, type Workspace } from "../../src/platform/workspace.ts";
import type { ToolExecutionContext } from "../../src/shared/tools.ts";
import { executeBatch } from "../../src/tool-runtime/execute-batch.ts";
import { runToolCall } from "../../src/tool-runtime/prepare-call.ts";
import { ToolRegistry } from "../../src/tool-runtime/registry.ts";
import { createBashTool } from "../../src/tools/bash.ts";
import { createBuiltinToolRegistry } from "../../src/tools/index.ts";

let root: string;
let workspace: Workspace;
const outputFiles = new Set<string>();

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "fishcode-bash-"));
	workspace = await createWorkspace(root);
});

afterEach(async () => {
	await Promise.all([...outputFiles].map((path) => rm(path, { force: true })));
	outputFiles.clear();
	await rm(root, { recursive: true, force: true });
});

function setup(options?: Parameters<typeof createBashTool>[1]) {
	const registry = new ToolRegistry();
	registry.register(createBashTool(workspace, options));
	return registry;
}

function context(signal = new AbortController().signal): ToolExecutionContext {
	return { workspaceRoot: root, sessionId: "test-session", runId: "test-run", signal };
}

function call(args: unknown, toolCallId = "bash-1") {
	return { toolCallId, toolName: "bash", argumentsJson: JSON.stringify(args) };
}

function logPath(details: { readonly logPath?: unknown } | null) {
	if (typeof details?.logPath !== "string") throw new Error("结果缺少日志路径");
	outputFiles.add(details.logPath);
	return details.logPath;
}

async function isProcessRunning(pid: number): Promise<boolean> {
	try {
		process.kill(pid, 0);
		// Linux 容器可能保留已退出但尚未回收的进程记录。
		return process.platform !== "linux" || !/\) Z /.test(await readFile(`/proc/${pid}/stat`, "utf8"));
	} catch (cause) {
		if (cause instanceof Error && "code" in cause && (cause.code === "ESRCH" || cause.code === "ENOENT")) return false;
		throw cause;
	}
}

describe("bash", () => {
	it("从工作区启动，收集 stdout/stderr 并在结束前发布带调用 ID 的进度", async () => {
		await writeFile(join(root, "marker.txt"), "workspace");
		const registry = setup();
		expect(registry.get("bash")).toMatchObject({ executionMode: "sequential", readOnly: false });
		const events: string[] = [];
		const result = await executeBatch(
			registry,
			[call({ command: 'grep -q workspace marker.txt && printf "stdout:中文\\n" && printf "stderr:提示\\n" >&2' })],
			context(),
			{
				onUpdate: (event) => {
					expect(event).toMatchObject({ type: "tool_update", payload: { toolCallId: "bash-1" } });
					events.push(event.payload.content);
				},
				onEvent: (event) => {
					events.push(event.type);
				},
			},
		);
		const outcome = result.outcomes[0];
		expect(result.error).toBeNull();
		expect(outcome).toMatchObject({
			status: "success",
			sideEffectStatus: "applied",
			details: { exitCode: 0, durationMs: expect.any(Number), timeoutMs: 120000, truncated: false, logPath: null },
		});
		expect(outcome?.content).toContain("stdout:中文");
		expect(outcome?.content).toContain("stderr:提示");
		expect(events.slice(0, -1).join("")).toContain("stdout:中文");
		expect(events.at(-1)).toBe("tool_end");
		expect(await readdir(root)).toEqual(["marker.txt"]);
	});

	it("保留退出码 1 和短错误输出，并继续执行后续调用", async () => {
		const result = await executeBatch(
			setup(),
			[call({ command: 'printf "failure" >&2; exit 1' }), call({ command: 'printf "next"' }, "bash-2")],
			context(),
		);
		const outcome = result.outcomes[0];
		expect(result.error).toBeNull();
		expect(outcome).toMatchObject({
			status: "error",
			sideEffectStatus: "applied",
			error: { code: "tool_error" },
			details: { exitCode: 1, logPath: null },
		});
		expect(outcome?.content).toContain("failure");
		expect(result.outcomes[1]).toMatchObject({ status: "success" });
		expect(await readdir(root)).toEqual([]);
	});

	it("输出过长时保留完整字符的末尾，日志可通过 read 读取", async () => {
		const registry = createBuiltinToolRegistry(workspace, { bash: { maxOutputBytes: 9 } });
		const result = await runToolCall(registry, call({ command: 'printf "开头很长的一行\\n🙂中文\\n"' }), context());
		expect(result).toMatchObject({
			status: "success",
			details: { truncated: true, output: "中文\n", logComplete: true },
		});
		const path = logPath(result.details);
		expect(dirname(await realpath(path))).toBe(await realpath(tmpdir()));
		expect(await readdir(root)).toEqual([]);
		expect(result.content).toContain(path);
		const log = await runToolCall(
			registry,
			{ toolName: "read", toolCallId: "read-log", argumentsJson: JSON.stringify({ path }) },
			context(),
		);
		expect(log.status).toBe("success");
		expect(log.content).toContain("开头很长的一行\n🙂中文\n");
	});

	it.each([
		["32 KiB", `first\n${"x".repeat(32762)}`, "\nlast\n"],
		["2000 行", `first\n${"x\n".repeat(1999)}`, "last\n"],
	])("恰好达到 %s 时留在内存，超限时补写此前的完整内容", async (_limit, atLimit, extra) => {
		let overflow = false;
		const registry = setup({
			run: async (_workspace, request) => {
				await request.onOutput?.({ channel: "stdout", chunk: Buffer.from(atLimit) });
				if (overflow) await request.onOutput?.({ channel: "stderr", chunk: Buffer.from(extra) });
				return { exitCode: 0, exitSignal: null, durationMs: 10, stopReason: null };
			},
		});
		const short = await runToolCall(registry, call({ command: "true" }), context());
		expect(short.details).toMatchObject({ truncated: false, logPath: null });
		expect(short.details?.output).toBe(atLimit);
		overflow = true;
		const long = await runToolCall(registry, call({ command: "true" }), context());
		expect(long.details).toMatchObject({
			output: expect.stringMatching(/last\n$/),
			truncated: true,
			logComplete: true,
		});
		const path = logPath(long.details);
		expect(dirname(await realpath(path))).toBe(await realpath(tmpdir()));
		expect(await readFile(path, "utf8")).toBe(atLimit + extra);
		expect(await readdir(root)).toEqual([]);
	});

	it("按行数保留末尾，并以每路输出独立解码跨块字符", async () => {
		const bytes = Buffer.from("🙂中文\n");
		const registry = setup({
			maxOutputLines: 2,
			run: async (_workspace, request) => {
				await request.onOutput?.({ channel: "stdout", chunk: Buffer.from("first\nsecond\n") });
				await request.onOutput?.({ channel: "stdout", chunk: bytes.subarray(0, 2) });
				await request.onOutput?.({ channel: "stderr", chunk: Buffer.from("stderr\n") });
				await request.onOutput?.({ channel: "stdout", chunk: bytes.subarray(2) });
				return { exitCode: 0, exitSignal: null, durationMs: 10, stopReason: null };
			},
		});
		const result = await runToolCall(registry, call({ command: "true" }), context());
		expect(result.details).toMatchObject({ output: "stderr\n🙂中文\n", truncated: true });
		expect(await readFile(logPath(result.details), "utf8")).toBe("first\nsecond\nstderr\n🙂中文\n");
	});

	it("慢速进度观察者不会积压更新或拖住命令", async () => {
		const previews: string[] = [];
		const registry = setup({
			run: async (_workspace, request) => {
				for (const text of ["first\n", "second\n", "last\n"]) {
					await request.onOutput?.({ channel: "stdout", chunk: Buffer.from(text) });
				}
				return { exitCode: 0, exitSignal: null, durationMs: 10, stopReason: null };
			},
		});
		const result = await runToolCall(registry, call({ command: "true" }), {
			...context(),
			onUpdate: (content) => {
				previews.push(content);
				return new Promise<void>(() => {});
			},
		});
		expect(previews).toEqual(["first\n"]);
		expect(result).toMatchObject({
			status: "success",
			details: { output: "first\nsecond\nlast\n", logComplete: true },
		});
	});

	it("运行器异常后保留部分日志并标明副作用未知", async () => {
		const registry = setup({
			maxOutputBytes: 4,
			run: async (_workspace, request) => {
				await request.onOutput?.({ channel: "stderr", chunk: Buffer.from("captured") });
				throw new Error("进程清理失败");
			},
		});
		const result = await runToolCall(registry, call({ command: "true" }), context());
		expect(result).toMatchObject({ status: "unknown", sideEffectStatus: "unknown", details: { logComplete: false } });
		expect(result.content).toContain("部分日志");
		expect(await readFile(logPath(result.details), "utf8")).toBe("captured");
	});

	it("默认环境不注入宿主密钥，宿主可显式传入项目变量", async () => {
		vi.stubEnv("DEEPSEEK_API_KEY", "fishcode-test-placeholder");
		const result = await runToolCall(
			setup({ env: { FISHCODE_TEST_PROJECT: "enabled" } }),
			call({
				command: '[[ ! -v DEEPSEEK_API_KEY && "$FISHCODE_TEST_PROJECT" == enabled ]]',
			}),
			context(),
		);
		expect(result).toMatchObject({ status: "success", details: { exitCode: 0 } });
	});

	it.each([
		{ command: "" },
		{ command: "true", timeout: 0 },
		{ command: "true", timeout: 601 },
		{ command: "true", timeout: "1" },
		{ command: "true", cwd: ".." },
	])("非法参数在启动前被拒绝 %j", async (args) => {
		const result = await runToolCall(setup(), call(args), context());
		expect(result).toMatchObject({
			status: "error",
			startedAt: null,
			sideEffectStatus: "none",
			details: { stage: "validation" },
		});
		expect(await readdir(root)).toEqual([]);
	});

	it("只包含空白的命令不会启动", async () => {
		const result = await runToolCall(setup(), call({ command: "  \t" }), context());
		expect(result).toMatchObject({ status: "error", sideEffectStatus: "none", error: { code: "tool_error" } });
		expect(await readdir(root)).toEqual([]);
	});

	it("配置的 Bash 不存在时明确报告，且不创建日志", async () => {
		const result = await runToolCall(
			setup({ bashPath: join(root, "missing-bash") }),
			call({ command: "true" }),
			context(),
		);
		expect(result).toMatchObject({ status: "error", sideEffectStatus: "none", error: { code: "config_error" } });
		expect(result.content).toContain("FISHCODE_BASH_PATH");
		expect(await readdir(root)).toEqual([]);
	});

	it("read 继续拒绝宽泛访问工作区以外的文件", async () => {
		const project = join(root, "project");
		await mkdir(project);
		const path = join(root, "fishcode-bash-orphan.log");
		await writeFile(path, "不属于当前工具的日志");
		const registry = createBuiltinToolRegistry(await createWorkspace(project));
		const result = await runToolCall(
			registry,
			{ toolName: "read", toolCallId: "read-log", argumentsJson: JSON.stringify({ path }) },
			context(),
		);
		expect(result).toMatchObject({ status: "error", details: { reason: "outside_workspace" } });
	});

	it("超时停止进程，保留此前的短输出", async () => {
		const result = await runToolCall(
			setup(),
			call({
				command: 'printf "before timeout\\n"; sleep 10; printf "after timeout"',
				timeout: 1,
			}),
			context(),
		);
		expect(result).toMatchObject({
			status: "unknown",
			sideEffectStatus: "unknown",
			details: { stopReason: "timeout", logPath: null, durationMs: expect.any(Number) },
		});
		expect(Number(result.details?.durationMs)).toBeLessThan(8000);
		expect(result.content).toContain("before timeout");
		expect(result.content).not.toContain("after timeout");
	}, 10000);

	it("取消 Bash 后等待实际子进程退出", async () => {
		const controller = new AbortController();
		let childPid: number | undefined;
		const registry = setup({ env: { FISHCODE_TEST_NODE: process.execPath.replaceAll("\\", "/") } });
		const result = await runToolCall(
			registry,
			call({
				command: "\"$FISHCODE_TEST_NODE\" -e 'console.log(process.pid); setTimeout(() => {}, 10000)' & wait",
				timeout: 5,
			}),
			{
				...context(controller.signal),
				onUpdate(content) {
					if (!/^\d+\s*$/.test(content)) return;
					childPid = Number(content.trim());
					controller.abort();
				},
			},
		);
		expect(result).toMatchObject({ status: "unknown", details: { stopReason: "cancelled", logComplete: true } });
		const pid = childPid;
		if (!pid) throw new Error("没有收到测试子进程的 PID");
		await expect.poll(() => isProcessRunning(pid)).toBe(false);
	}, 10000);

	it.skipIf(process.platform !== "win32")(
		"启动阶段取消时不放行用户命令",
		async () => {
			const controller = new AbortController();
			const registry = setup({
				run: (cwd, request, backend) =>
					runProcess(cwd, request, {
						...backend,
						async prepare(pid, signal) {
							if (!backend?.prepare) throw new Error("Git Bash 缺少启动握手");
							controller.abort();
							await backend.prepare(pid, signal);
						},
					}),
			});
			const result = await runToolCall(
				registry,
				call({ command: "printf ran > command-ran.txt", timeout: 5 }),
				context(controller.signal),
			);
			expect(result).toMatchObject({ status: "unknown", details: { stopReason: "cancelled" } });
			expect(await readdir(root)).not.toContain("command-ran.txt");
		},
		10000,
	);

	it.each(["timeout", "cancelled"])(
		"Bash 先退出后仍可因 %s 清理持有输出管道的后台进程",
		async (reason) => {
			const controller = new AbortController();
			let bashExited = false;
			let childPid: number | undefined;
			let abortAfterExit: (() => void) | undefined;
			const registry = setup({
				env: { FISHCODE_TEST_NODE: process.execPath.replaceAll("\\", "/") },
				run: (workspace, request, backend) =>
					runProcess(workspace, request, {
						...backend,
						spawn(executable, args, options) {
							const child = spawn(executable, args, options);
							child.once("exit", () => {
								bashExited = true;
								abortAfterExit?.();
							});
							return child;
						},
					}),
			});
			const result = await runToolCall(
				registry,
				call({
					command: "\"$FISHCODE_TEST_NODE\" -e 'console.log(process.pid); setTimeout(() => {}, 9000)' & :",
					timeout: 2,
				}),
				{
					...context(controller.signal),
					onUpdate(content) {
						const pid = /^([1-9]\d*)\r?$/m.exec(content);
						if (!pid) return;
						childPid = Number(pid[1]);
						if (reason === "cancelled") {
							if (bashExited) controller.abort();
							else abortAfterExit = () => controller.abort();
						}
					},
				},
			);
			expect(bashExited).toBe(true);
			expect(childPid).toBeGreaterThan(0);
			expect(result).toMatchObject({
				status: "unknown",
				details: { exitCode: 0, stopReason: reason, logComplete: true, durationMs: expect.any(Number) },
			});
			expect(Number(result.details?.durationMs)).toBeLessThan(6500);
			const pid = childPid;
			if (pid === undefined) throw new Error("没有收到后台进程的 PID");
			await expect.poll(() => isProcessRunning(pid)).toBe(false);
		},
		15000,
	);
});

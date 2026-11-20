import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFileAccess } from "../../src/platform/file-access.ts";
import { FileQueue } from "../../src/platform/file-queue.ts";
import { limitOutput } from "../../src/platform/output-limit.ts";
import { resolveBash, runProcess } from "../../src/platform/process-runner.ts";
import { terminateProcessTree } from "../../src/platform/process-tree.ts";
import { createWorkspace } from "../../src/platform/workspace.ts";

let fixture: string;
let root: string;
let outside: string;

function deferred() {
	let resolve: () => void = () => {
		throw new Error("Promise 尚未初始化");
	};
	let reject: (cause: unknown) => void = () => {
		throw new Error("Promise 尚未初始化");
	};
	const promise = new Promise<void>((complete, fail) => {
		resolve = complete;
		reject = fail;
	});
	return { promise, resolve, reject };
}

beforeEach(async () => {
	fixture = await realpath(await mkdtemp(join(tmpdir(), "fishcode-platform-")));
	root = join(fixture, "repo");
	outside = join(fixture, "repo-other");
	await mkdir(root);
	await mkdir(outside);
});

afterEach(async () => {
	await rm(fixture, { recursive: true, force: true });
});

describe("工作区与文件访问", () => {
	it("解析工作区内文件，并由本地文件后端排他创建", async () => {
		const workspace = await createWorkspace(root);
		const files = createFileAccess(workspace);
		const target = await workspace.resolveFile("a.txt", "write");
		expect(target).toEqual({ path: join(root, "a.txt"), exists: false });
		const opened = await files.openExclusive("a.txt");
		try {
			await opened.writeFile("文件内容", "utf8");
		} finally {
			await opened.close();
		}
		await expect(files.openExclusive("a.txt")).rejects.toMatchObject({ code: "EEXIST" });
		const existing = await files.openRead("a.txt");
		try {
			expect(await existing.readFile("utf8")).toBe("文件内容");
		} finally {
			await existing.close();
		}
	});

	it("拒绝 .. 和同名前缀的工作区外路径", async () => {
		const workspace = await createWorkspace(root);
		await expect(workspace.resolveFile("../repo-other/a.txt", "write")).rejects.toMatchObject({
			reason: "outside_workspace",
		});
		await expect(workspace.resolveFile(join(outside, "a.txt"), "read")).rejects.toMatchObject({
			reason: "outside_workspace",
		});
	});

	it.skipIf(process.platform !== "win32")("拒绝跨盘、盘符相对路径和备用数据流", async () => {
		const workspace = await createWorkspace(root);
		const otherDrive = root[0]?.toLowerCase() === "z" ? "Y" : "Z";
		await expect(workspace.resolveFile(`${otherDrive}:\\some.txt`, "write")).rejects.toMatchObject({
			reason: "outside_workspace",
		});
		await expect(workspace.resolveFile("C:some.txt", "write")).rejects.toMatchObject({ reason: "invalid_path" });
		await expect(workspace.resolveFile("a.txt:stream", "write")).rejects.toMatchObject({ reason: "invalid_path" });
	});

	it("拒绝指向外部的目录链接，包括通过链接创建尚不存在的文件", async () => {
		await writeFile(join(outside, "existing.txt"), "external");
		await symlink(outside, join(root, "external"), process.platform === "win32" ? "junction" : "dir");
		const workspace = await createWorkspace(root);
		await expect(workspace.resolveFile("external/existing.txt", "read")).rejects.toMatchObject({
			reason: "outside_workspace",
		});
		await expect(workspace.resolveFile("external/missing/deeper/new.txt", "write")).rejects.toMatchObject({
			reason: "outside_workspace",
		});
		await expect(workspace.resolveDirectory("external")).rejects.toMatchObject({ reason: "outside_workspace" });
	});

	it("拒绝向目录写文件", async () => {
		await mkdir(join(root, "folder"));
		const files = createFileAccess(await createWorkspace(root));
		await expect(files.openExclusive("folder")).rejects.toMatchObject({ reason: "not_file" });
	});

	it("宿主附加的只读根允许读取日志，且不能作为写入根或进程 cwd", async () => {
		const logPath = join(outside, "run.txt");
		await writeFile(logPath, "logs");
		const workspace = await createWorkspace(root, { readRoots: [outside] });
		await expect(workspace.resolveFile(logPath, "read")).resolves.toEqual({ path: logPath, exists: true });
		await expect(workspace.resolveFile(logPath, "write")).rejects.toMatchObject({ reason: "outside_workspace" });
		await expect(workspace.resolveDirectory(outside)).rejects.toMatchObject({ reason: "outside_workspace" });
	});
});

describe("文件队列", () => {
	it("同时提交经不同路径指向同一个尚未创建的文件时，第二次操作在第一次写入完成后读取", async () => {
		const folder = join(root, "real");
		await mkdir(folder);
		await symlink(folder, join(root, "alias"), process.platform === "win32" ? "junction" : "dir");
		const workspace = await createWorkspace(root);
		const queue = new FileQueue();
		const first = await workspace.resolveFile("alias/new.txt", "write");
		const second = await workspace.resolveFile("real/new.txt", "write");
		const entered = deferred();
		const unblock = deferred();
		const writing = queue.run(first.path, async () => {
			entered.resolve();
			await unblock.promise;
			await writeFile(first.path, "version 1");
		});
		await entered.promise;
		let readStarted = false;
		const reading = queue.run(second.path, () => {
			readStarted = true;
			return readFile(second.path, "utf8");
		});
		await setImmediate();
		const readWhileWriting = readStarted;
		unblock.resolve();
		const [, snapshot] = await Promise.all([writing, reading]);
		expect(readWhileWriting).toBe(false);
		expect(snapshot).toBe("version 1");
	});

	it("等待中的调用取消后跳过操作，前一项失败也不会卡住后续项", async () => {
		const queue = new FileQueue();
		const path = join(root, "a.txt");
		const blocker = deferred();
		const controller = new AbortController();
		const first = queue.run(path, () => blocker.promise);
		const cancelled = queue.run(path, () => writeFile(path, "unexpected"), controller.signal);
		const results = Promise.allSettled([
			first,
			cancelled,
			queue.run(path, () => writeFile(path, "final", { flag: "wx" })),
		]);
		controller.abort();
		blocker.reject(new Error("first failed"));
		const [failed, skipped, last] = await results;
		expect(failed?.status).toBe("rejected");
		expect(skipped).toMatchObject({ status: "rejected", reason: { name: "AbortError" } });
		expect(last?.status).toBe("fulfilled");
		expect(await readFile(path, "utf8")).toBe("final");
	});
});

describe("输出限额", () => {
	it("按完整行返回续读位置，CRLF 计为一个换行", () => {
		expect(limitOutput("第一\r\n第二\r\n第三", { maxLines: 2, maxBytes: 64, firstLine: 3 })).toEqual({
			text: "第一\r\n第二\r\n",
			truncated: true,
			nextOffset: 5,
			logPath: null,
		});
	});

	it("单行超长时保留完整 UTF-8 字符，且不提供会跳过内容的行号", () => {
		expect(limitOutput("中文🙂\n下一行", { maxLines: 10, maxBytes: 8 })).toMatchObject({
			text: "中文",
			truncated: true,
			nextOffset: null,
		});
	});

	it("尾部可以按字节截断并附上完整日志路径", () => {
		const logPath = join(root, "run.log");
		expect(limitOutput("旧\n🙂中文", { maxLines: 1, maxBytes: 7, direction: "tail", logPath })).toEqual({
			text: "中文",
			truncated: true,
			nextOffset: null,
			logPath,
		});
	});
});

describe("进程运行", () => {
	it("Windows 未找到 Git Bash 时报告配置项，不使用系统 bash.exe 兜底", async () => {
		await expect(resolveBash({ platform: "win32", env: {}, probe: async () => false })).rejects.toMatchObject({
			code: "config_error",
			message: expect.stringMatching(/Git Bash.*FISHCODE_BASH_PATH/),
		});
	});

	it("选择宿主明确配置的 Bash 路径", async () => {
		const executable = join(root, "Git", "bin", "bash.exe");
		await expect(resolveBash({ configuredPath: executable, probe: async (path) => path === executable })).resolves.toBe(
			executable,
		);
	});

	it("使用实际 Bash 在授权子目录运行，分别交付 stdout 和 stderr", async (context) => {
		let executable: string;
		try {
			executable = await resolveBash();
		} catch (cause) {
			if (cause instanceof Error && "code" in cause && cause.code === "config_error") {
				context.skip(true, cause.message);
				return;
			}
			throw cause;
		}
		const cwd = join(root, "nested");
		await mkdir(cwd);
		await writeFile(join(cwd, "input.txt"), "中文");
		const output = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
		const result = await runProcess(await createWorkspace(root), {
			executable,
			args: ["-c", 'read -r text < input.txt; printf "%s" "$text"; printf "%s" "stderr" >&2'],
			cwd: "nested",
			env: {},
			timeoutMs: 5000,
			onOutput: ({ channel, chunk }) => {
				output[channel].push(chunk);
			},
		});
		expect(result).toMatchObject({ exitCode: 0, stopReason: null });
		expect(Buffer.concat(output.stdout).toString("utf8")).toBe("中文");
		expect(Buffer.concat(output.stderr).toString("utf8")).toBe("stderr");
	}, 8000);

	it("cwd 越界时不会启动进程", async () => {
		const workspace = await createWorkspace(root);
		const result = runProcess(
			workspace,
			{ executable: process.execPath, args: [], cwd: outside, env: {} },
			{
				spawn: () => {
					throw new Error("不应启动");
				},
			},
		);
		await expect(result).rejects.toMatchObject({ reason: "outside_workspace" });
	});

	it("按原样传递 argv 并等待输出消费完成，保留非零退出码", async () => {
		const workspace = await createWorkspace(root);
		const output: string[] = [];
		const result = await runProcess(workspace, {
			executable: process.execPath,
			args: ["-e", "process.stdout.write(process.argv[1]); process.exitCode = 7", "中文 & 空格"],
			env: {},
			onOutput: async ({ chunk }) => {
				await setImmediate();
				output.push(chunk.toString("utf8"));
			},
		});
		expect(result).toMatchObject({ exitCode: 7, stopReason: null });
		expect(output.join("")).toBe("中文 & 空格");
	});

	it("接到取消后终止进程树并等待清理后返回", async () => {
		const workspace = await createWorkspace(root);
		const controller = new AbortController();
		let childPid: number | undefined;
		const result = await runProcess(workspace, {
			executable: process.execPath,
			args: [
				"-e",
				"const child = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 8000)']); console.log(child.pid); setTimeout(() => {}, 8000)",
			],
			env: {},
			signal: controller.signal,
			onOutput: ({ chunk }) => {
				childPid = Number(chunk.toString("utf8").trim());
				controller.abort();
			},
		});
		expect(result.stopReason).toBe("cancelled");
		const pid = childPid;
		if (!pid) throw new Error("未得到子进程 PID");
		// POSIX 可能短暂保留已退出进程的记录，等待系统回收。
		await expect
			.poll(() => {
				try {
					process.kill(pid, 0);
					return true;
				} catch {
					return false;
				}
			})
			.toBe(false);
	}, 10000);

	it("在超时后等待终止函数与输出关闭，并区分超时和主动取消", async () => {
		const killed = deferred();
		const release = deferred();
		let returned = false;
		const running = runProcess(
			await createWorkspace(root),
			{
				executable: process.execPath,
				args: ["-e", "setTimeout(() => {}, 8000)"],
				env: {},
				timeoutMs: 100,
			},
			{
				spawn,
				terminate: async (pid) => {
					await terminateProcessTree(pid);
					killed.resolve();
					await release.promise;
				},
			},
		).finally(() => {
			returned = true;
		});
		const alreadyReturned = await Promise.race([
			killed.promise.then(async () => {
				await setImmediate();
				return returned;
			}),
			running.then(() => true),
		]).finally(() => release.resolve());
		const result = await running;
		expect(result.stopReason).toBe("timeout");
		expect(alreadyReturned).toBe(false);
	});
});

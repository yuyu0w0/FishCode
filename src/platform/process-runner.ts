import { type ChildProcess, type SpawnOptions, spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { posix, win32 } from "node:path";
import type { Readable } from "node:stream";
import { MAX_TIMEOUT_MS } from "../config/defaults.ts";
import { terminateProcessTree } from "./process-tree.ts";
import type { Workspace } from "./workspace.ts";

interface BashOptions {
	readonly configuredPath?: string | null;
	readonly platform?: NodeJS.Platform;
	readonly env?: NodeJS.ProcessEnv;
	readonly probe?: (path: string) => Promise<boolean>;
}

class BashNotFoundError extends Error {
	readonly code = "config_error";

	constructor(message: string) {
		super(message);
		this.name = "BashNotFoundError";
	}
}

export async function resolveBash(options: BashOptions = {}): Promise<string> {
	const { configuredPath, platform = process.platform, env = process.env } = options;
	const windows = platform === "win32";
	const paths = windows ? win32 : posix;
	const probe =
		options.probe ??
		(async (path: string) => {
			try {
				await access(path, windows ? constants.F_OK : constants.X_OK);
				return (await stat(path)).isFile();
			} catch {
				return false;
			}
		});
	if (configuredPath != null) {
		if (paths.isAbsolute(configuredPath) && (await probe(configuredPath))) return configuredPath;
		throw new BashNotFoundError("FISHCODE_BASH_PATH 必须指向可访问的 Bash 可执行文件（绝对路径）");
	}

	const candidates = windows
		? [
				env.ProgramW6432 && win32.join(env.ProgramW6432, "Git", "bin", "bash.exe"),
				env.ProgramFiles && win32.join(env.ProgramFiles, "Git", "bin", "bash.exe"),
				env["ProgramFiles(x86)"] && win32.join(env["ProgramFiles(x86)"], "Git", "bin", "bash.exe"),
				env.LOCALAPPDATA && win32.join(env.LOCALAPPDATA, "Programs", "Git", "bin", "bash.exe"),
			]
		: ["/bin/bash", "/usr/bin/bash", "/usr/local/bin/bash"];
	for (const candidate of new Set(candidates)) {
		if (candidate && paths.isAbsolute(candidate) && (await probe(candidate))) return candidate;
	}
	throw new BashNotFoundError(`找不到 ${windows ? "Git Bash" : "Bash"}，请设置 FISHCODE_BASH_PATH`);
}

interface ProcessOutput {
	readonly channel: "stdout" | "stderr";
	readonly chunk: Buffer;
}

interface ProcessRequest {
	readonly executable: string;
	readonly args: readonly string[];
	readonly cwd?: string;
	readonly env: NodeJS.ProcessEnv;
	readonly timeoutMs?: number;
	readonly signal?: AbortSignal;
	readonly onOutput?: (output: ProcessOutput) => void | Promise<void>;
}

interface ProcessBackend {
	readonly spawn?: (executable: string, args: readonly string[], options: SpawnOptions) => ChildProcess;
	/** 子进程在 stdin 上等待放行，准备完成后才能执行实际命令。 */
	readonly prepare?: (pid: number, signal: AbortSignal) => Promise<void>;
	readonly terminate?: (pid: number, rootExited: boolean) => Promise<void>;
}

interface ProcessResult {
	readonly exitCode: number | null;
	readonly exitSignal: NodeJS.Signals | null;
	readonly durationMs: number;
	readonly stopReason: "timeout" | "cancelled" | null;
}

export async function runProcess(
	workspace: Workspace,
	request: ProcessRequest,
	backend: ProcessBackend = {},
): Promise<ProcessResult> {
	const { executable, args, env, signal, timeoutMs, onOutput } = request;
	if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS)) {
		throw new RangeError("进程超时必须是有效的毫秒数");
	}
	signal?.throwIfAborted();
	const cwd = await workspace.resolveDirectory(request.cwd);
	signal?.throwIfAborted();

	const started = performance.now();
	const child: ChildProcess = (backend.spawn ?? spawn)(executable, args, {
		cwd,
		env,
		shell: false,
		windowsHide: true,
		detached: process.platform !== "win32",
		stdio: [backend.prepare ? "pipe" : "ignore", "pipe", "pipe"],
	});
	const startup = new AbortController();
	let closed = false;
	let stopReason: ProcessResult["stopReason"] = null;
	let termination: Promise<void> | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const failures: unknown[] = [];

	function stopProcess(): void {
		const pid = child.pid;
		if (closed || termination || pid === undefined) return;
		startup.abort();
		child.stdin?.destroy();
		termination = Promise.resolve()
			.then(() =>
				backend.terminate
					? backend.terminate(pid, child.exitCode !== null || child.signalCode !== null)
					: terminateProcessTree(pid),
			)
			.catch((cause: unknown) => {
				failures.push(new Error("无法完成进程树清理", { cause }));
				// 尽力关闭本进程持有的资源，同时保留进程树清理失败的事实。
				child.kill("SIGKILL");
				child.stdout?.destroy();
				child.stderr?.destroy();
			});
	}

	function requestStop(reason: "timeout" | "cancelled"): void {
		if (closed || stopReason !== null) return;
		stopReason = reason;
		stopProcess();
	}

	function onAbort(): void {
		requestStop("cancelled");
	}

	function onChildError(cause: Error): void {
		failures.push(cause);
		stopProcess();
	}

	function onStdinError(cause: Error): void {
		if (!startup.signal.aborted) onChildError(cause);
	}

	async function releaseStartup(): Promise<void> {
		if (!backend.prepare || child.pid === undefined || !child.stdin || startup.signal.aborted) return;
		try {
			await backend.prepare(child.pid, startup.signal);
			if (!startup.signal.aborted) child.stdin.end("\n");
		} catch (cause) {
			if (startup.signal.aborted) return;
			failures.push(cause);
			stopProcess();
		}
	}

	async function consume(stream: Readable | null, channel: ProcessOutput["channel"]): Promise<void> {
		if (!stream) return;
		try {
			for await (const value of stream) {
				const chunk: unknown = value;
				if (onOutput && Buffer.isBuffer(chunk)) await onOutput({ channel, chunk });
			}
		} catch (cause) {
			failures.push(cause);
			stopProcess();
		}
	}

	child.on("error", onChildError);
	child.stdin?.on("error", onStdinError);
	const completion = new Promise<Pick<ProcessResult, "exitCode" | "exitSignal">>((resolve) => {
		// exit 只能说明主进程退出，close 才说明子进程的输出管道已关闭。
		child.once("close", (exitCode: number | null, exitSignal: NodeJS.Signals | null) => {
			closed = true;
			startup.abort();
			clearTimeout(timer);
			resolve({ exitCode, exitSignal });
		});
	});
	signal?.addEventListener("abort", onAbort, { once: true });
	if (signal?.aborted) onAbort();
	if (timeoutMs !== undefined && stopReason === null) timer = setTimeout(() => requestStop("timeout"), timeoutMs);

	try {
		const [exit] = await Promise.all([
			completion,
			consume(child.stdout, "stdout"),
			consume(child.stderr, "stderr"),
			releaseStartup(),
		]);
		await termination;
		if (failures.length === 1) throw failures[0];
		if (failures.length > 1) throw new AggregateError(failures, "进程运行或清理失败");
		return { ...exit, stopReason, durationMs: performance.now() - started };
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", onAbort);
		child.removeListener("error", onChildError);
		child.stdin?.removeListener("error", onStdinError);
	}
}

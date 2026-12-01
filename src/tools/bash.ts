import { randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import { access, type FileHandle, open, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { Type } from "typebox";
import { MAX_TIMEOUT_MS, TOOLS_DEFAULTS, type ToolsConfig } from "../config/defaults.ts";
import { limitOutput } from "../platform/output-limit.ts";
import { resolveBash, runProcess } from "../platform/process-runner.ts";
import {
	captureGitBashGroup,
	type GitBashGroup,
	terminateGitBashTree,
	terminateProcessTree,
} from "../platform/process-tree.ts";
import type { Workspace } from "../platform/workspace.ts";
import type { ErrorCode } from "../shared/errors.ts";
import type { ToolDefinition, ToolExecutionContext, ToolExecutionOutput } from "../shared/tools.ts";

type BashOptions = Partial<Pick<ToolsConfig, "bashPath" | "bashDefaultTimeoutMs" | "bashMaxTimeoutMs">> & {
	readonly maxOutputBytes?: number;
	readonly maxOutputLines?: number;
	readonly env?: NodeJS.ProcessEnv;
	readonly run?: typeof runProcess;
};

const PROGRESS_INTERVAL_MS = 100;
const DEFAULT_OUTPUT_BYTES = 32768;
const DEFAULT_OUTPUT_LINES = 2000;
const INHERITED_ENV = [
	"PATH",
	"PATHEXT",
	"SystemRoot",
	"WINDIR",
	"COMSPEC",
	"HOME",
	"USERPROFILE",
	"TEMP",
	"TMP",
	"TMPDIR",
	"LANG",
	"LC_ALL",
	"LC_CTYPE",
];

function childEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
	const windows = process.platform === "win32";
	const env: NodeJS.ProcessEnv = {};
	for (const key of INHERITED_ENV) {
		const value = process.env[key];
		if (value !== undefined) env[windows ? key.toUpperCase() : key] = value;
	}
	for (const [key, value] of Object.entries(overrides)) {
		env[windows ? key.toUpperCase() : key] = value;
	}
	return env;
}

async function gitBashRuntime(executable: string) {
	if (process.platform !== "win32" || basename(executable).toLowerCase() !== "bash.exe") return undefined;
	const bin = dirname(executable);
	if (basename(bin).toLowerCase() !== "bin") return undefined;
	const parent = dirname(bin);
	const install = basename(parent).toLowerCase() === "usr" ? dirname(parent) : parent;
	const usrBin = join(install, "usr", "bin");
	const bash = join(usrBin, "bash.exe");
	const ps = join(usrBin, "ps.exe");
	try {
		await Promise.all([access(bash), access(ps)]);
		// 直接启动真实 Bash，保证 Node 拿到的 PID 可在 MSYS 进程表中定位。
		return { bash, ps, path: [join(install, "mingw64", "bin"), usrBin, join(install, "cmd")] };
	} catch {
		return undefined;
	}
}

function createOutputCollector(maxBytes: number, maxLines: number, onUpdate: ToolExecutionContext["onUpdate"]) {
	const decoders = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") };
	const streamBytes = { stdout: 0, stderr: 0 };
	let writes: Promise<void> = Promise.resolve();
	let log: { path: string; file: FileHandle } | undefined;
	let tail = "";
	let bufferedBytes = 0;
	let bufferedNewlines = 0;
	let dropped = false;
	let lastUpdate = Number.NEGATIVE_INFINITY;
	let lastPreview: string | undefined;
	let updatePending = false;

	function preview() {
		const limited = limitOutput(tail, { maxBytes, maxLines, direction: "tail" });
		return {
			output: limited.text,
			truncated: dropped || limited.truncated,
			stdoutBytes: streamBytes.stdout,
			stderrBytes: streamBytes.stderr,
		};
	}

	function publish(force = false): void {
		const now = performance.now();
		if (!onUpdate || updatePending || (!force && now - lastUpdate < PROGRESS_INTERVAL_MS)) return;
		const { output } = preview();
		if (!output || output === lastPreview) return;
		lastUpdate = now;
		lastPreview = output;
		try {
			const pending = onUpdate(output);
			if (pending) {
				updatePending = true;
				void pending
					.catch(() => {})
					.finally(() => {
						updatePending = false;
					});
			}
		} catch {
			// 进度观察者出错时，继续执行并保留命令日志。
		}
	}

	function append(text: string): Promise<void> {
		if (!text) return writes;
		// 合并两个管道时串行写日志，每个管道等待写入后再取下一块。
		writes = writes.then(async () => {
			const previous = tail;
			tail += text;
			// 字符数上界留出 UTF-8 截断所需的前瞻，并避免从半个代理对开始。
			if (tail.length > maxBytes + 2) {
				tail = tail.slice(-(maxBytes + 2)).replace(/^[\uDC00-\uDFFF]/u, "");
				dropped = true;
			}
			if (!log) {
				bufferedBytes += Buffer.byteLength(text, "utf8");
				bufferedNewlines += text.match(/\n/g)?.length ?? 0;
				const lineCount = bufferedNewlines + (text.endsWith("\n") ? 0 : 1);
				if (bufferedBytes > maxBytes || lineCount > maxLines) {
					const path = join(await realpath(tmpdir()), `fishcode-bash-${randomUUID()}.log`);
					log = { path, file: await open(path, "wx", 0o600) };
					// 超限前的输出仍在内存中，从头补写，再继续流式落盘。
					await log.file.writeFile(previous, "utf8");
				}
			}
			await log?.file.writeFile(text, "utf8");
			publish();
		});
		return writes;
	}

	return {
		preview,
		get logPath() {
			return log?.path ?? null;
		},
		push({ channel, chunk }: { channel: keyof typeof decoders; chunk: Buffer }) {
			streamBytes[channel] += chunk.byteLength;
			return append(decoders[channel].write(chunk));
		},
		async finish() {
			await append(decoders.stdout.end() + decoders.stderr.end());
			publish(true);
		},
		async close(registerLog?: (path: string, info: Stats) => void) {
			if (!log) return;
			try {
				if (registerLog) registerLog(log.path, await log.file.stat());
			} finally {
				await log.file.close();
			}
		},
	};
}

function commandSchema(maxTimeoutMs: number) {
	return Type.Object(
		{
			command: Type.String({ minLength: 1, description: "在 Bash 中运行的命令" }),
			timeout: Type.Optional(
				Type.Number({ minimum: 0.001, maximum: maxTimeoutMs / 1000, description: "超时时间（秒）" }),
			),
		},
		{ additionalProperties: false },
	);
}

export function createBashTool(
	workspace: Workspace,
	options: BashOptions = {},
	registerLog?: (path: string, info: Stats) => void,
): ToolDefinition<ReturnType<typeof commandSchema>> {
	const {
		bashPath = process.env.FISHCODE_BASH_PATH ?? TOOLS_DEFAULTS.bashPath,
		bashDefaultTimeoutMs = TOOLS_DEFAULTS.bashDefaultTimeoutMs,
		bashMaxTimeoutMs = TOOLS_DEFAULTS.bashMaxTimeoutMs,
		maxOutputBytes = DEFAULT_OUTPUT_BYTES,
		maxOutputLines = DEFAULT_OUTPUT_LINES,
		env,
		run = runProcess,
	} = options;
	if (
		![bashDefaultTimeoutMs, bashMaxTimeoutMs, maxOutputBytes, maxOutputLines].every(
			(n) => Number.isSafeInteger(n) && n >= 1,
		) ||
		bashDefaultTimeoutMs > bashMaxTimeoutMs ||
		bashMaxTimeoutMs > MAX_TIMEOUT_MS
	)
		throw new RangeError("Bash 输出限额或超时配置无效");

	return {
		toolName: "bash",
		description: `在工作区根目录运行 Bash 命令。timeout 单位为秒，默认 ${bashDefaultTimeoutMs / 1000} 秒，最多 ${bashMaxTimeoutMs / 1000} 秒。输出超过 ${maxOutputLines} 行或 ${maxOutputBytes} 字节时，返回末尾和完整日志路径。工作目录限制不隔离命令的文件访问。`,
		parametersSchema: commandSchema(bashMaxTimeoutMs),
		executionMode: "sequential",
		async execute({ command, timeout }, { signal, onUpdate }): Promise<ToolExecutionOutput> {
			const timeoutMs =
				timeout === undefined ? bashDefaultTimeoutMs : Math.min(Math.ceil(timeout * 1000), bashMaxTimeoutMs);
			let collector: ReturnType<typeof createOutputCollector> | undefined;
			let processResult: Awaited<ReturnType<typeof runProcess>> | undefined;
			let sideEffectStatus: ToolExecutionOutput["sideEffectStatus"] = "none";
			let logComplete = false;
			let failure: { code: ErrorCode; message: string } | null = null;

			try {
				signal.throwIfAborted();
				if (!command.trim() || command.includes("\0")) throw new Error("Bash 命令为空或包含 NUL 字符");
				const executable = await resolveBash({ configuredPath: bashPath });
				const gitBash = await gitBashRuntime(executable);
				const processEnv = childEnv(env);
				if (gitBash) processEnv.PATH = [...gitBash.path, processEnv.PATH].filter(Boolean).join(delimiter);
				signal.throwIfAborted();
				collector = createOutputCollector(maxOutputBytes, maxOutputLines, onUpdate);

				signal.throwIfAborted();
				// 进入进程运行器后若收不到退出证据，不能推断命令未产生副作用。
				sideEffectStatus = "unknown";
				let group: GitBashGroup | undefined;
				// 单独用 stdin 放行，启动协议不进入命令输出。
				const script = gitBash
					? `IFS= read -r _fishcode_start || exit 125\nunset _fishcode_start\n${command}`
					: command;
				processResult = await run(
					workspace,
					{
						executable: gitBash?.bash ?? executable,
						args: ["--noprofile", "--norc", "-c", script],
						env: processEnv,
						timeoutMs,
						signal,
						onOutput: collector.push,
					},
					gitBash && {
						async prepare(pid, signal) {
							group = await captureGitBashGroup(pid, gitBash.ps, processEnv, signal);
						},
						async terminate(pid, rootExited) {
							if (group) await terminateGitBashTree(group, gitBash.ps, processEnv, rootExited);
							else if (!rootExited) await terminateProcessTree(pid);
						},
					},
				);
				if (processResult.exitCode !== null && processResult.stopReason === null) sideEffectStatus = "applied";
				await collector.finish();
				logComplete = true;
			} catch (cause) {
				const code =
					cause instanceof Error && "code" in cause && cause.code === "config_error"
						? "config_error"
						: signal.aborted && sideEffectStatus !== "unknown"
							? "cancelled"
							: "tool_error";
				failure = { code, message: cause instanceof Error ? cause.message : "Bash 执行失败" };
			} finally {
				try {
					await collector?.close(registerLog);
				} catch {
					logComplete = false;
					failure ??= { code: "tool_error", message: "无法关闭 Bash 日志" };
				}
			}

			const exitCode = processResult?.exitCode ?? null;
			const exitSignal = processResult?.exitSignal ?? null;
			const stopReason = processResult?.stopReason ?? null;
			const durationMs = processResult?.durationMs ?? null;
			if (stopReason || (processResult && exitCode !== 0)) {
				const message =
					stopReason === "timeout"
						? `Bash 命令超时（${timeoutMs / 1000} 秒）`
						: stopReason === "cancelled"
							? "Bash 命令已取消"
							: exitCode !== null
								? `Bash 退出码 ${exitCode}`
								: `Bash 因信号 ${exitSignal ?? "未知"} 退出`;
				failure = { code: "tool_error", message: failure ? `${message}。另有错误：${failure.message}` : message };
			}
			const logPath = collector?.logPath ?? null;
			const preview = collector?.preview() ?? { output: "", truncated: false, stdoutBytes: 0, stderrBytes: 0 };
			const details = { ...preview, exitCode, exitSignal, durationMs, stopReason, logPath, logComplete, timeoutMs };
			const title = failure?.message ?? "Bash 退出码 0";
			const lines = [durationMs === null ? title : `${title}（耗时 ${Math.round(durationMs)} ms）`];
			if (preview.truncated) lines.push("[输出已截断，以下为末尾]");
			if (preview.output) lines.push(preview.output);
			if (logPath && (preview.truncated || failure))
				lines.push(`[${logComplete ? "完整日志" : "部分日志"}：${logPath}]`);
			return {
				status:
					sideEffectStatus === "unknown"
						? "unknown"
						: failure?.code === "cancelled"
							? "cancelled"
							: failure
								? "error"
								: "success",
				sideEffectStatus,
				content: lines.join("\n"),
				details,
				error: failure ? { ...failure, retryable: false, details } : null,
			};
		},
	};
}

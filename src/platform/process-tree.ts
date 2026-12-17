import { execFile } from "node:child_process";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

interface MsysProcess {
	readonly pid: number;
	readonly ppid: number;
	readonly pgid: number;
	readonly winPid: number;
}

export type GitBashGroup = Pick<MsysProcess, "pid" | "pgid" | "winPid">;

async function terminateWindowsTree(pids: readonly number[]): Promise<void> {
	const executable = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
	try {
		await execFileAsync(executable, ["/T", "/F", ...pids.flatMap((pid) => ["/PID", String(pid)])], {
			windowsHide: true,
			timeout: 5000,
		});
	} catch (cause) {
		// 多个 PID 可能属于同一个 Windows 进程树，较早的终止操作可能已关闭后面的目标。
		for (const pid of pids) {
			try {
				process.kill(pid, 0);
			} catch (error) {
				if (typeof error === "object" && error !== null && "code" in error && error.code === "ESRCH") continue;
			}
			throw cause;
		}
	}
}

async function readMsysProcesses(psPath: string, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<MsysProcess[]> {
	const { stdout } = await execFileAsync(psPath, ["-l"], { env, signal, timeout: 3000, windowsHide: true });
	const records: MsysProcess[] = [];
	for (const line of stdout.split("\n")) {
		const match = /^\s*(?:[A-Z]\s*)?(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s/.exec(line);
		if (match) {
			records.push({ pid: Number(match[1]), ppid: Number(match[2]), pgid: Number(match[3]), winPid: Number(match[4]) });
		}
	}
	return records;
}

/** 在 Bash 等待启动放行时记录其独立进程组，避免在命令退出后才找组长。 */
export async function captureGitBashGroup(
	winPid: number,
	psPath: string,
	env: NodeJS.ProcessEnv,
	signal: AbortSignal,
): Promise<GitBashGroup> {
	const startup = AbortSignal.any([signal, AbortSignal.timeout(3000)]);
	try {
		while (true) {
			const shell = (await readMsysProcesses(psPath, env, startup)).find((record) => record.winPid === winPid);
			if (shell) {
				if (shell.pid <= 1 || shell.pid !== shell.pgid) throw new Error("Git Bash 未建立独立的 MSYS 进程组");
				return { pid: shell.pid, pgid: shell.pgid, winPid };
			}
			await delay(25, undefined, { signal: startup });
		}
	} catch (cause) {
		signal.throwIfAborted();
		throw new Error("无法在 Git Bash 启动时记录独立的 MSYS 进程组", { cause });
	}
}

/** 组长退出后仍可根据已记录的 PGID 找到管道尚未关闭的后台进程。 */
export async function terminateGitBashTree(
	group: GitBashGroup,
	psPath: string,
	env: NodeJS.ProcessEnv,
	rootExited: boolean,
): Promise<void> {
	let records: MsysProcess[];
	try {
		records = await readMsysProcesses(psPath, env);
	} catch (cause) {
		if (!rootExited) await terminateProcessTree(group.winPid);
		throw new Error("无法查询 Git Bash 的 MSYS 进程树", { cause });
	}
	const related = new Set([group.pid]);
	for (const record of records) {
		if (record.pgid === group.pgid) related.add(record.pid);
	}
	for (let size = 0; size < related.size; ) {
		size = related.size;
		for (const record of records) {
			if (related.has(record.ppid)) related.add(record.pid);
		}
	}
	// 已退出的 Windows PID 可能被复用，只终止进程表中仍关联到这一组的 PID。
	const pids = new Set(rootExited ? [] : [group.winPid]);
	for (const record of records) {
		if (record.winPid > 0 && related.has(record.pid)) pids.add(record.winPid);
	}
	if (!pids.size) return;
	await terminateWindowsTree([...pids]);
	// 循环启动短进程时，第一次快照和终止之间可能出现新成员。只复查原独立进程组。
	for (let attempt = 0; attempt < 3; attempt++) {
		const members = (await readMsysProcesses(psPath, env)).filter((record) => record.pgid === group.pgid);
		if (!members.length) return;
		if (members.some((record) => record.pid === group.pid && record.winPid !== group.winPid))
			throw new Error("Git Bash 进程组已被复用，停止清理");
		if (attempt === 2) throw new Error("Git Bash 进程组仍有活动进程");
		const remaining = members.map((record) => record.winPid).filter((pid) => pid > 0);
		if (remaining.length) await terminateWindowsTree(remaining);
	}
}

/** 仅终止由运行器启动的进程。POSIX 子进程必须是独立进程组的组长。 */
export async function terminateProcessTree(pid: number): Promise<void> {
	if (!Number.isSafeInteger(pid) || pid <= 0) throw new RangeError("进程 PID 必须是正整数");
	if (process.platform === "win32") {
		await terminateWindowsTree([pid]);
		return;
	}
	try {
		process.kill(-pid, "SIGKILL");
	} catch (cause) {
		if (typeof cause !== "object" || cause === null || !("code" in cause) || cause.code !== "ESRCH") {
			throw cause;
		}
	}
}

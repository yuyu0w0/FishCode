import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** 仅终止由运行器启动的进程。POSIX 子进程必须是独立进程组的组长。 */
export async function terminateProcessTree(pid: number): Promise<void> {
	if (!Number.isSafeInteger(pid) || pid <= 0) throw new RangeError("进程 PID 必须是正整数");
	if (process.platform === "win32") {
		const executable = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
		await execFileAsync(executable, ["/PID", String(pid), "/T", "/F"], { windowsHide: true });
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

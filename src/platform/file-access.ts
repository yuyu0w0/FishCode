import { randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import { open, rename, stat, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Workspace } from "./workspace.ts";

export type FileAccess = ReturnType<typeof createFileAccess>;

interface FileBackend {
	readonly open?: typeof open;
	readonly rename?: typeof rename;
	readonly stat?: typeof stat;
	readonly unlink?: typeof unlink;
}

export class FileReplaceError extends Error {
	readonly reason: "target_changed" | "cleanup_failed";

	constructor(reason: FileReplaceError["reason"], message: string, cause?: unknown) {
		super(message, { cause });
		this.reason = reason;
	}
}

export function sameFileVersion(before: Stats, after: Stats): boolean {
	return (
		before.dev === after.dev &&
		before.ino === after.ino &&
		before.mode === after.mode &&
		before.size === after.size &&
		before.mtimeMs === after.mtimeMs &&
		before.ctimeMs === after.ctimeMs
	);
}

/** 调用方负责关闭文件句柄，并可在关闭前进行分块读取或写入。 */
export function createFileAccess(workspace: Workspace, backend: FileBackend = {}) {
	const { open: openFile = open, rename: move = rename, stat: statFile = stat, unlink: removeFile = unlink } = backend;
	return {
		async openRead(path: string, signal?: AbortSignal) {
			const target = await workspace.resolveFile(path, "read");
			signal?.throwIfAborted();
			return openFile(target.path, "r");
		},
		async openExclusive(path: string, signal?: AbortSignal) {
			const target = await workspace.resolveFile(path, "write");
			signal?.throwIfAborted();
			return openFile(target.path, "wx");
		},
		/** 先写同目录临时文件，再按原路径提交。提交成功后保留已完成的事实。 */
		async replaceFile(path: string, bytes: Uint8Array, options: { expected?: Stats; signal?: AbortSignal } = {}) {
			const { expected, signal } = options;
			const target = await workspace.resolveFile(path, "write");
			if (!target.exists) throw new FileReplaceError("target_changed", "待替换的文件已不存在");
			const before = expected ?? (await statFile(target.path));
			const temporaryPath = join(dirname(target.path), `.fishcode-${randomUUID()}.tmp`);
			signal?.throwIfAborted();
			const temporary = await openFile(temporaryPath, "wx", 0o600);
			try {
				try {
					signal?.throwIfAborted();
					await temporary.writeFile(bytes, signal ? { signal } : undefined);
					await temporary.chmod(before.mode & 0o777);
				} finally {
					await temporary.close();
				}
				const current = await workspace.resolveFile(path, "write");
				if (!current.exists || current.path !== target.path || !sameFileVersion(before, await statFile(current.path))) {
					throw new FileReplaceError("target_changed", "文件在提交前已变化，请重新读取后再编辑");
				}
				signal?.throwIfAborted();
				await move(temporaryPath, target.path);
			} catch (cause) {
				try {
					await removeFile(temporaryPath);
				} catch (cleanup) {
					if (typeof cleanup !== "object" || cleanup === null || !("code" in cleanup) || cleanup.code !== "ENOENT") {
						throw new FileReplaceError(
							"cleanup_failed",
							`无法清理临时文件：${temporaryPath}`,
							new AggregateError([cause, cleanup]),
						);
					}
				}
				throw cause;
			}
		},
	};
}

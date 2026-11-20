import { open } from "node:fs/promises";
import type { Workspace } from "./workspace.ts";

export type FileAccess = ReturnType<typeof createFileAccess>;

/** 调用方负责关闭文件句柄，并可在关闭前进行分块读取或写入。 */
export function createFileAccess(workspace: Workspace, backend: { readonly open: typeof open } = { open }) {
	return {
		async openRead(path: string, signal?: AbortSignal) {
			const target = await workspace.resolveFile(path, "read");
			signal?.throwIfAborted();
			return backend.open(target.path, "r");
		},
		async openExclusive(path: string, signal?: AbortSignal) {
			const target = await workspace.resolveFile(path, "write");
			signal?.throwIfAborted();
			return backend.open(target.path, "wx");
		},
	};
}

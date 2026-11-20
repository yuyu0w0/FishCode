import { lstat, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

type FileAccessMode = "read" | "write";
type WorkspacePathReason = "invalid_path" | "outside_workspace" | "not_file" | "not_directory";
type PathBackend = { readonly lstat: typeof lstat; readonly realpath: typeof realpath; readonly stat: typeof stat };

interface WorkspaceOptions {
	readonly readRoots?: readonly string[];
	readonly writeRoots?: readonly string[];
	readonly backend?: PathBackend;
}

interface Root {
	readonly absolute: string;
	readonly real: string;
}

export interface ResolvedFile {
	readonly path: string;
	readonly exists: boolean;
}

export interface Workspace {
	readonly resolveFile: (path: string, access: FileAccessMode) => Promise<ResolvedFile>;
	readonly resolveDirectory: (path?: string) => Promise<string>;
}

export class WorkspacePathError extends Error {
	readonly reason: WorkspacePathReason;
	readonly path: string;

	constructor(reason: WorkspacePathReason, path: string, message: string) {
		super(message);
		this.name = "WorkspacePathError";
		this.reason = reason;
		this.path = path;
	}
}

function contains(root: string, path: string): boolean {
	const fromRoot = relative(root, path);
	return !isAbsolute(fromRoot) && fromRoot !== ".." && !fromRoot.startsWith(`..${sep}`);
}

function missing(cause: unknown): boolean {
	return typeof cause === "object" && cause !== null && "code" in cause && cause.code === "ENOENT";
}

function validateInput(path: string): void {
	if (path.length === 0 || path.includes("\0")) {
		throw new WorkspacePathError("invalid_path", path, "路径为空或包含 NUL 字符");
	}
	if (process.platform !== "win32") return;
	const withoutDrive = path.replace(/^[a-z]:[\\/]/i, "");
	if (
		withoutDrive.includes(":") ||
		/^[\\/](?![\\/])/.test(path) ||
		/^[\\/]{2}[?.][\\/]/.test(path) ||
		withoutDrive
			.split(/[\\/]/)
			.some(
				(part) =>
					part !== "." &&
					part !== ".." &&
					(/[. ]$/.test(part) || /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(part)),
			)
	) {
		throw new WorkspacePathError("invalid_path", path, "不支持有歧义的 Windows 路径");
	}
}

export async function createWorkspace(rootPath: string, options: WorkspaceOptions = {}): Promise<Workspace> {
	const backend = options.backend ?? { lstat, realpath, stat };

	async function loadRoot(path: string): Promise<Root> {
		validateInput(path);
		const absolute = resolve(path);
		const real = await backend.realpath(absolute);
		if (!(await backend.stat(real)).isDirectory()) {
			throw new WorkspacePathError("not_directory", path, "授权根必须是目录");
		}
		return { absolute, real };
	}

	const workspace = await loadRoot(rootPath);
	const reads = [workspace, ...(await Promise.all((options.readRoots ?? []).map(loadRoot)))];
	const writes = [workspace, ...(await Promise.all((options.writeRoots ?? []).map(loadRoot)))];

	async function authorizedPath(path: string, roots: readonly Root[], allowMissing: boolean) {
		validateInput(path);
		const absolute = resolve(workspace.absolute, path);
		const candidates = roots.filter((root) => contains(root.absolute, absolute) || contains(root.real, absolute));
		if (candidates.length === 0) {
			throw new WorkspacePathError("outside_workspace", path, "路径超出授权根");
		}

		let ancestor = absolute;
		const suffix: string[] = [];
		while (allowMissing) {
			try {
				// lstat 能区分不存在的条目与目标已丢失的符号链接。
				await backend.lstat(ancestor);
				break;
			} catch (cause) {
				const parent = dirname(ancestor);
				if (!missing(cause) || parent === ancestor) throw cause;
				suffix.push(basename(ancestor));
				ancestor = parent;
			}
		}
		const real = await backend.realpath(ancestor);
		const target = suffix.length > 0 ? join(real, ...suffix.reverse()) : real;
		if (!candidates.some((root) => contains(root.real, real) && contains(root.real, target))) {
			throw new WorkspacePathError("outside_workspace", path, "路径指向授权根之外");
		}
		const info = await backend.stat(real);
		if (suffix.length > 0 && !info.isDirectory()) {
			throw new WorkspacePathError("not_directory", path, "新文件的父路径必须是目录");
		}
		return { target, exists: suffix.length === 0, info };
	}

	return {
		async resolveFile(path, access) {
			const { target, exists, info } = await authorizedPath(
				path,
				access === "read" ? reads : writes,
				access === "write",
			);
			if (exists && !info.isFile()) {
				throw new WorkspacePathError("not_file", path, "目标必须是普通文件");
			}
			return { path: target, exists };
		},
		async resolveDirectory(path = ".") {
			const { target, info } = await authorizedPath(path, [workspace], false);
			if (!info.isDirectory()) throw new WorkspacePathError("not_directory", path, "工作目录必须是目录");
			return target;
		},
	};
}

import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { Type } from "typebox";
import { createFileAccess, type FileAccess, FileReplaceError } from "../platform/file-access.ts";
import { type FileQueue, fileQueue } from "../platform/file-queue.ts";
import { type Workspace, WorkspacePathError } from "../platform/workspace.ts";
import type { SideEffectStatus, ToolDefinition, ToolExecutionOutput } from "../shared/tools.ts";
import { fileToolPath } from "./path-reference.ts";

const parametersSchema = Type.Object(
	{
		path: Type.String({ minLength: 1, description: "目标文件路径" }),
		content: Type.String({ description: "要写入的完整 UTF-8 文本" }),
		overwrite: Type.Optional(Type.Boolean({ description: "允许覆盖已有文件，默认为 false" })),
	},
	{ additionalProperties: false },
);

interface WriteOptions {
	readonly files?: Pick<FileAccess, "openExclusive" | "replaceFile">;
	readonly queue?: FileQueue;
}

class WriteError extends Error {
	readonly reason: "file_exists" | "invalid_text" | "target_changed";

	constructor(reason: WriteError["reason"], message: string) {
		super(message);
		this.reason = reason;
	}
}

export function createWriteTool(
	workspace: Workspace,
	options: WriteOptions = {},
): ToolDefinition<typeof parametersSchema> {
	const { files = createFileAccess(workspace), queue = fileQueue } = options;

	return {
		toolName: "write",
		description: "创建 UTF-8 文件并按需创建父目录。默认保留已有文件。仅在 overwrite=true 时允许整文件覆盖。",
		parametersSchema,
		executionMode: "sequential",
		async execute({ path: input, content, overwrite = false }, { signal }): Promise<ToolExecutionOutput> {
			const path = fileToolPath(input);
			let stage: "resolve" | "queue" | "parents" | "open" | "write" | "close" | "replace" = "resolve";
			let operation: "create" | "overwrite" | null = null;
			let parentsCreated: boolean | null = false;
			let fileCreated = false;
			let bytesWritten: number | null = null;
			let sideEffectStatus: SideEffectStatus = "none";
			try {
				signal.throwIfAborted();
				const bytes = Buffer.from(content, "utf8");
				if (bytes.toString("utf8") !== content) throw new WriteError("invalid_text", "内容无法无损保存为 UTF-8");
				const initial = await workspace.resolveFile(path, "write");
				stage = "queue";
				return await queue.run(
					initial.path,
					async () => {
						stage = "resolve";
						const target = await workspace.resolveFile(path, "write");
						if (target.path !== initial.path) throw new WriteError("target_changed", "目标路径已变化，请重试");

						if (target.exists) {
							if (!overwrite) throw new WriteError("file_exists", "文件已存在，整文件覆盖需要 overwrite=true");
							operation = "overwrite";
							stage = "replace";
							await files.replaceFile(target.path, bytes, { signal });
							sideEffectStatus = "applied";
							bytesWritten = bytes.length;
						} else {
							operation = "create";
							stage = "parents";
							signal.throwIfAborted();
							try {
								parentsCreated = (await mkdir(dirname(target.path), { recursive: true })) !== undefined;
							} catch (cause) {
								// 递归创建可能在失败前已创建部分目录。
								parentsCreated = null;
								sideEffectStatus = "unknown";
								throw cause;
							}
							if (parentsCreated) sideEffectStatus = "applied";
							stage = "open";
							const checked = await workspace.resolveFile(path, "write");
							if (checked.path !== target.path) throw new WriteError("target_changed", "创建父目录后目标路径已变化");
							const file = await files.openExclusive(target.path, signal).catch((cause: unknown) => {
								if (typeof cause === "object" && cause !== null && "code" in cause && cause.code === "EEXIST") {
									throw new WriteError("file_exists", "文件已由其他操作创建，未覆盖");
								}
								throw cause;
							});
							fileCreated = true;
							sideEffectStatus = "applied";
							stage = "write";
							try {
								signal.throwIfAborted();
								await file.writeFile(bytes, { signal });
								bytesWritten = bytes.length;
								stage = "close";
							} finally {
								await file.close();
							}
						}

						return {
							status: "success",
							sideEffectStatus,
							content: `已${fileCreated ? "创建" : "覆盖"} ${path}（${bytesWritten} 字节）`,
							details: {
								path,
								operation,
								parentsCreated,
								fileCreated,
								bytesWritten,
								linesWritten: (content.match(/\n/g)?.length ?? 0) + Number(!!content && !content.endsWith("\n")),
							},
							error: null,
						};
					},
					signal,
				);
			} catch (cause) {
				if (cause instanceof FileReplaceError && cause.reason === "cleanup_failed") sideEffectStatus = "unknown";
				const cancelled = sideEffectStatus !== "unknown" && signal.aborted;
				const reason = cancelled
					? "cancelled"
					: cause instanceof WriteError || cause instanceof FileReplaceError || cause instanceof WorkspacePathError
						? cause.reason
						: "io_error";
				const message = cancelled ? "写入已取消" : cause instanceof Error ? cause.message : "写入失败";
				const text = `${path}：${message}`;
				const details = { path, stage, operation, parentsCreated, fileCreated, bytesWritten, reason };
				return {
					status: sideEffectStatus === "unknown" ? "unknown" : cancelled ? "cancelled" : "error",
					sideEffectStatus,
					content: text,
					details,
					error: { code: cancelled ? "cancelled" : "tool_error", message: text, retryable: false, details },
				};
			}
		},
	};
}

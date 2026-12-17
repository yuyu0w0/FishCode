import { createPatch } from "diff";
import { type Static, Type } from "typebox";
import { createFileAccess, type FileAccess, FileReplaceError, sameFileVersion } from "../platform/file-access.ts";
import { type FileQueue, fileQueue } from "../platform/file-queue.ts";
import { type Workspace, WorkspacePathError } from "../platform/workspace.ts";
import type { ToolDefinition, ToolExecutionOutput } from "../shared/tools.ts";
import { fileToolPath } from "./path-reference.ts";

const parametersSchema = Type.Object(
	{
		path: Type.String({ minLength: 1, description: "待修改的 UTF-8 文件路径" }),
		edits: Type.Array(
			Type.Object(
				{
					oldText: Type.String({ minLength: 1, description: "原文件中唯一的非空文本" }),
					newText: Type.String({ description: "替换后的文本，空字符串表示删除" }),
				},
				{ additionalProperties: false },
			),
			{ minItems: 1 },
		),
	},
	{ additionalProperties: false },
);

type EditEntry = Static<typeof parametersSchema>["edits"][number];

interface EditOptions {
	readonly files?: Pick<FileAccess, "openRead" | "replaceFile">;
	readonly queue?: FileQueue;
}

class EditError extends Error {
	readonly reason: "no_match" | "multiple_matches" | "overlap" | "not_text" | "missing_file";
	readonly editIndex: number | null;

	constructor(reason: EditError["reason"], message: string, editIndex: number | null = null) {
		super(message);
		this.reason = reason;
		this.editIndex = editIndex;
	}
}

function applyEdits(source: string, edits: readonly EditEntry[]): string {
	const crOffsets: number[] = [];
	const normalized = source.replace(/\r\n/g, (_match, offset: number) => {
		crOffsets.push(offset - crOffsets.length);
		return "\n";
	});

	function originalOffset(offset: number): number {
		// CRLF 视为一个换行，替换位置映射回原文，避免重写未改动的换行。
		let low = 0;
		let high = crOffsets.length;
		while (low < high) {
			const middle = Math.floor((low + high) / 2);
			if ((crOffsets[middle] ?? Number.POSITIVE_INFINITY) < offset) low = middle + 1;
			else high = middle;
		}
		return offset + low;
	}

	const fileEnding = /\r?\n/.exec(source)?.[0] ?? "\n";
	const replacements = edits
		.map(({ oldText, newText }, index) => {
			const editIndex = index + 1;
			const original = oldText.replaceAll("\r\n", "\n");
			const match = normalized.indexOf(original);
			if (match < 0) throw new EditError("no_match", `第 ${editIndex} 项 oldText 在原文件中未找到`, editIndex);
			if (normalized.indexOf(original, match + 1) >= 0) {
				throw new EditError("multiple_matches", `第 ${editIndex} 项 oldText 在原文件中出现多次`, editIndex);
			}
			const start = originalOffset(match);
			const end = originalOffset(match + original.length);
			const replacement = newText.replaceAll("\r\n", "\n");
			if (replacement === original) {
				return { start, end, editIndex, replacement: source.slice(start, end) };
			}
			// 混合换行文件使用位置之后遇到的第一个换行，找不到时沿用文件的首个换行。
			const nextLf = source.indexOf("\n", start);
			const ending = nextLf === -1 ? fileEnding : source[nextLf - 1] === "\r" ? "\r\n" : "\n";
			return { start, end, editIndex, replacement: replacement.replaceAll("\n", ending) };
		})
		.sort((a, b) => b.start - a.start);

	const parts: string[] = [];
	let end = source.length;
	for (const item of replacements) {
		if (item.end > end) throw new EditError("overlap", `第 ${item.editIndex} 项与另一项编辑重叠`, item.editIndex);
		parts.push(source.slice(item.end, end), item.replacement);
		end = item.start;
	}
	parts.push(source.slice(0, end));
	return parts.reverse().join("");
}

export function createEditTool(
	workspace: Workspace,
	options: EditOptions = {},
): ToolDefinition<typeof parametersSchema> {
	const { files = createFileAccess(workspace), queue = fileQueue } = options;
	return {
		toolName: "edit",
		description:
			"替换一个 UTF-8 文件中的指定文本。每项 oldText 必须在同一份原文中恰好出现一次，并且各项互不重叠。全部验证成功后提交一次并返回差异。",
		parametersSchema,
		executionMode: "sequential",
		async execute({ path: input, edits }, { signal }): Promise<ToolExecutionOutput> {
			const path = fileToolPath(input);
			try {
				const target = await workspace.resolveFile(path, "write");
				if (!target.exists) throw new EditError("missing_file", "待编辑文件不存在");
				return await queue.run(
					target.path,
					async () => {
						const current = await workspace.resolveFile(path, "write");
						if (!current.exists || current.path !== target.path) {
							throw new FileReplaceError("target_changed", "待编辑文件路径已变化，请重新读取");
						}
						const file = await files.openRead(current.path, signal);
						let original: string;
						let version: Awaited<ReturnType<typeof file.stat>>;
						try {
							const before = await file.stat();
							const bytes = await file.readFile({ signal });
							const after = await file.stat();
							if (!sameFileVersion(before, after)) {
								throw new FileReplaceError("target_changed", "读取期间文件已变化，请重新读取");
							}
							version = before;
							try {
								original = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
							} catch {
								throw new EditError("not_text", "文件包含非法 UTF-8 字节");
							}
						} finally {
							await file.close();
						}
						signal.throwIfAborted();
						if (original.includes("\0")) throw new EditError("not_text", "文件包含 NUL 字符");
						const bom = original.startsWith("\uFEFF") ? "\uFEFF" : "";
						const edited = bom + applyEdits(original.slice(bom.length), edits);
						const bytes = Buffer.from(edited, "utf8");
						if (edited.includes("\0") || bytes.toString("utf8") !== edited) {
							throw new EditError("not_text", "编辑结果无法保存为普通 UTF-8 文本");
						}
						const changed = original !== edited;
						const diff = changed ? createPatch(path, original, edited) : "";
						const details = { path, changed, editCount: edits.length, diff };
						const content = changed ? `已修改 ${path}（${edits.length} 处）\n${diff}` : `${path} 内容未变化。`;
						if (changed) await files.replaceFile(path, bytes, { expected: version, signal });
						return { status: "success", sideEffectStatus: changed ? "applied" : "none", content, details, error: null };
					},
					signal,
				);
			} catch (cause) {
				const unknown = cause instanceof FileReplaceError && cause.reason === "cleanup_failed";
				const cancelled = !unknown && signal.aborted;
				const reason =
					cause instanceof EditError || cause instanceof WorkspacePathError || cause instanceof FileReplaceError
						? cause.reason
						: cancelled
							? "cancelled"
							: "io_error";
				const message = cancelled ? "编辑已取消，原文件未替换" : cause instanceof Error ? cause.message : "编辑失败";
				const details = { path, reason, editIndex: cause instanceof EditError ? cause.editIndex : null };
				const content = `${path}：${message}`;
				return {
					status: unknown ? "unknown" : cancelled ? "cancelled" : "error",
					sideEffectStatus: unknown ? "unknown" : "none",
					content,
					details,
					error: { code: cancelled ? "cancelled" : "tool_error", message: content, retryable: false, details },
				};
			}
		},
	};
}

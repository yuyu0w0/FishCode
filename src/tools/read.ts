import { Type } from "typebox";
import { TOOLS_DEFAULTS, type ToolsConfig } from "../config/defaults.ts";
import { limitOutput } from "../platform/output-limit.ts";
import { WorkspacePathError } from "../platform/workspace.ts";
import type { ToolDefinition, ToolExecutionOutput } from "../shared/tools.ts";
import { fileToolPath } from "./path-reference.ts";

const READ_BLOCK_BYTES = 8192;
const parametersSchema = Type.Object(
	{
		path: Type.String({ minLength: 1, description: "要读取的文件路径" }),
		offset: Type.Optional(
			Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER, description: "起始行号，从 1 开始" }),
		),
		limit: Type.Optional(Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER, description: "最多返回的行数" })),
	},
	{ additionalProperties: false },
);

type ReadOptions = Pick<ToolsConfig, "readDefaultLines" | "readMaxOutputBytes">;

interface ReadHandle {
	read(buffer: Buffer): Promise<{ readonly bytesRead: number }>;
	close(): Promise<void>;
}

interface ReadFiles {
	openRead(path: string, signal: AbortSignal): Promise<ReadHandle>;
}

class ReadError extends Error {
	readonly reason: "not_text" | "offset_out_of_range";

	constructor(reason: ReadError["reason"], message: string, cause?: unknown) {
		super(message, { cause });
		this.reason = reason;
	}
}

async function collectText(file: ReadHandle, offset: number, limit: number, maxBytes: number, signal: AbortSignal) {
	const buffer = Buffer.alloc(READ_BLOCK_BYTES);
	const decoder = new TextDecoder("utf-8", { fatal: true });
	const parts: string[] = [];
	let skippedLines = 0;
	let bytes = 0;
	let newlines = 0;

	while (true) {
		signal.throwIfAborted();
		const { bytesRead } = await file.read(buffer);
		signal.throwIfAborted();
		const eof = bytesRead === 0;
		let chunk: string;
		try {
			chunk = decoder.decode(buffer.subarray(0, bytesRead), { stream: !eof });
		} catch (cause) {
			throw new ReadError("not_text", "文件包含非法 UTF-8 字节", cause);
		}
		if (chunk.includes("\0")) throw new ReadError("not_text", "文件包含 NUL 字符，无法作为文本读取");

		let start = 0;
		while (skippedLines < offset - 1) {
			const newline = chunk.indexOf("\n", start);
			if (newline === -1) {
				start = chunk.length;
				break;
			}
			skippedLines++;
			start = newline + 1;
		}
		const part = chunk.slice(start);
		if (part.length > 0) {
			// 多保留至多一块，用真实的后续内容判断是否截断。
			parts.push(part);
			bytes += Buffer.byteLength(part, "utf8");
			newlines += part.match(/\n/g)?.length ?? 0;
			if (bytes > maxBytes || newlines > limit || (newlines === limit && !part.endsWith("\n"))) break;
		}
		if (eof) break;
	}

	if (offset > 1 && parts.length === 0) {
		throw new ReadError("offset_out_of_range", `起始行号 ${offset} 超出文件范围`);
	}
	return parts.join("");
}

export function createReadTool(
	files: ReadFiles,
	options: Partial<ReadOptions> = {},
): ToolDefinition<typeof parametersSchema> {
	const {
		readDefaultLines: defaultLines = TOOLS_DEFAULTS.readDefaultLines,
		readMaxOutputBytes: maxBytes = TOOLS_DEFAULTS.readMaxOutputBytes,
	} = options;
	if (![defaultLines, maxBytes].every((value) => Number.isSafeInteger(value) && value > 0)) {
		throw new RangeError("read 的默认行数和字节限额必须是正的安全整数");
	}

	return {
		toolName: "read",
		description: `读取工作区内的 UTF-8 文本。行号从 1 开始，默认最多 ${defaultLines} 行，正文上限 ${maxBytes} 字节。可使用结果的 nextOffset 继续读取。`,
		parametersSchema,
		executionMode: "parallel",
		readOnly: true,
		async execute({ path: input, offset = 1, limit = defaultLines }, { signal }): Promise<ToolExecutionOutput> {
			const path = fileToolPath(input);
			try {
				signal.throwIfAborted();
				const file = await files.openRead(path, signal);
				let text: string;
				try {
					text = await collectText(file, offset, limit, maxBytes, signal);
				} finally {
					await file.close();
				}
				signal.throwIfAborted();

				const output = limitOutput(text, { maxBytes, maxLines: limit, firstLine: offset });
				const returnedLines =
					(output.text.match(/\n/g)?.length ?? 0) + (output.text.length > 0 && !output.text.endsWith("\n") ? 1 : 0);
				const startLine = returnedLines > 0 ? offset : null;
				const endLine = returnedLines > 0 ? offset + returnedLines - 1 : null;
				const details = {
					path,
					startLine,
					endLine,
					textBytes: Buffer.byteLength(output.text, "utf8"),
					truncated: output.truncated,
					nextOffset: output.nextOffset,
				};
				const header = startLine === null ? path : `${path}（第 ${startLine}–${endLine} 行）`;
				let content = text.length === 0 ? `${header}\n空文件。` : `${header}\n${output.text}`;
				if (output.truncated) {
					content +=
						output.nextOffset === null
							? "\n[输出已截断：起始行超过字节限额，只返回该行的可显示前缀。]"
							: `\n[输出已截断：使用 offset=${output.nextOffset} 继续读取。]`;
				}
				return { status: "success", sideEffectStatus: "none", content, details, error: null };
			} catch (cause) {
				const cancelled = signal.aborted;
				const reason = cancelled
					? "cancelled"
					: cause instanceof ReadError || cause instanceof WorkspacePathError
						? cause.reason
						: "io_error";
				const explanation = cancelled ? "读取已取消" : cause instanceof Error ? cause.message : "未知读取错误";
				const content = `${path}：${explanation}`;
				const details = { path, reason };
				return {
					status: cancelled ? "cancelled" : "error",
					sideEffectStatus: "none",
					content,
					details,
					error: { code: cancelled ? "cancelled" : "tool_error", message: content, retryable: false, details },
				};
			}
		},
	};
}

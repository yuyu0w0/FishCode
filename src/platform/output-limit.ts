interface OutputLimitOptions {
	readonly maxBytes: number;
	readonly maxLines: number;
	readonly direction?: "head" | "tail";
	readonly firstLine?: number;
	readonly logPath?: string;
}

interface LimitedOutput {
	readonly text: string;
	readonly truncated: boolean;
	readonly nextOffset: number | null;
	readonly logPath: string | null;
}

const LF = 10;
const CR = 13;

function isContinuation(bytes: Buffer, offset: number): boolean {
	return ((bytes[offset] ?? 0) & 0xc0) === 0x80;
}

/** 截断已收集的文本。调用方负责保证读取、采集和日志的资源边界。 */
export function limitOutput(text: string, options: OutputLimitOptions): LimitedOutput {
	const { maxBytes, maxLines, direction = "head", firstLine = 1 } = options;
	if (![maxBytes, maxLines, firstLine].every((value) => Number.isSafeInteger(value) && value > 0)) {
		throw new RangeError("输出字节数、行数及起始行号必须是正的安全整数");
	}
	const bytes = Buffer.from(text, "utf8");
	const size = bytes.length;
	let start = 0;
	let end = size;
	let nextOffset: number | null = null;

	if (direction === "tail") {
		const minimum = Math.max(0, size - maxBytes);
		start = minimum;
		while (start < size && isContinuation(bytes, start)) start++;
		if (start > 0 && bytes[start] === LF && bytes[start - 1] === CR) start++;
		let lines = 0;
		// 末尾的换行符属于最后一行，不额外计成空行。
		for (let i = size - 2; i >= start; i--) {
			if (bytes[i] === LF && ++lines === maxLines) {
				start = i + 1;
				break;
			}
		}
	} else {
		end = Math.min(size, maxBytes);
		while (end > 0 && isContinuation(bytes, end)) end--;
		if (end > 0 && bytes[end - 1] === CR && bytes[end] === LF) end--;
		let lines = 0;
		let lastComplete = 0;
		for (let i = 0; i < end; i++) {
			if (bytes[i] !== LF) continue;
			lastComplete = i + 1;
			if (++lines === maxLines) {
				end = lastComplete;
				break;
			}
		}
		if (end < size && lastComplete > 0) {
			end = lastComplete;
			nextOffset = firstLine + lines;
		}
	}

	const truncated = start > 0 || end < size;
	return {
		text: bytes.toString("utf8", start, end),
		truncated,
		nextOffset,
		logPath: truncated ? (options.logPath ?? null) : null,
	};
}

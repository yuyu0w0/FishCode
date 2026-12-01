import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { type FileHandle, lstat, mkdir, open, readdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, relative, resolve } from "node:path";
import { type TSchema, Type } from "typebox";
import { Compile } from "typebox/compile";
import { DEFAULT_STATE_DIRECTORY_NAME } from "../config/defaults.ts";
import { fileQueue } from "../platform/file-queue.ts";
import type { SessionEntry, SessionMetadata, SessionRecovery, SessionStore } from "../shared/sessions.ts";
import { recoverRuns, recoverToolCalls } from "./recovery.ts";
import { readBackups, writeBackupLog } from "./recovery-backups.ts";

const text = Type.String();
const id = Type.String({ minLength: 1 });
const count = Type.Integer({ minimum: 0 });
const nullableText = Type.Union([text, Type.Null()]);
const tokens = Type.Union([count, Type.Null()]);
const tokenUsage = Type.Object({
	inputTokens: tokens,
	outputTokens: tokens,
	totalTokens: tokens,
	cacheHitTokens: tokens,
	cacheMissTokens: tokens,
});
const details = Type.Union([Type.Object({}), Type.Null()]);
const metadata = Type.Object({
	sessionId: id,
	schemaVersion: Type.Literal(1),
	workspaceRoot: id,
	createdAt: id,
	updatedAt: id,
});
const toolCall = Type.Object({ toolCallId: id, toolName: id, argumentsJson: text });
const commonMessage = { messageId: id, createdAt: id };
const message = Type.Union([
	Type.Object({ ...commonMessage, role: Type.Enum(["system", "user"]), content: text }),
	Type.Object({
		...commonMessage,
		role: Type.Literal("assistant"),
		content: nullableText,
		reasoningContent: nullableText,
		toolCalls: Type.Array(toolCall),
	}),
	Type.Object({ ...commonMessage, role: Type.Literal("tool"), toolCallId: id, content: text }),
]);
const checkpoint = Type.Object({
	checkpointId: id,
	historyVersion: count,
	coveredThroughMessageId: id,
	summary: text,
	createdAt: id,
});
const steer = Type.Object({ steerId: id, content: text, receivedAt: id });
const error = Type.Union([
	Type.Null(),
	Type.Object({
		code: Type.Enum([
			"config_not_implemented",
			"config_error",
			"protocol_error",
			"transport_error",
			"output_truncated",
			"content_filtered",
			"provider_overloaded",
			"tool_error",
			"context_error",
			"persistence_error",
			"cancelled",
			"timeout",
			"internal_error",
		]),
		message: text,
		retryable: Type.Boolean(),
		details,
	}),
]);
const outcome = Type.Object({
	toolCallId: id,
	toolName: text,
	status: Type.Enum(["success", "error", "cancelled", "not_started", "unknown"]),
	sideEffectStatus: Type.Enum(["none", "applied", "unknown"]),
	content: text,
	details,
	error,
	startedAt: nullableText,
	finishedAt: id,
});
const runResult = Type.Object({
	sessionId: id,
	runId: id,
	stopReason: Type.Enum([
		"model_stop",
		"cancelled",
		"max_turns",
		"max_tool_calls",
		"max_duration",
		"model_error",
		"protocol_error",
		"output_truncated",
		"tool_effect_unknown",
		"context_error",
		"persistence_error",
		"internal_error",
	]),
	modelFinishReason: Type.Union([
		Type.Enum(["stop", "tool_calls", "length", "content_filter", "insufficient_system_resource", "aborted"]),
		Type.Null(),
	]),
	finalMessageId: nullableText,
	usage: tokenUsage,
	usageIncomplete: Type.Boolean(),
	modelAttemptCount: count,
	toolResults: Type.Array(outcome),
	unappliedSteers: Type.Array(steer),
	error,
	startedAt: id,
	finishedAt: id,
	durationMs: Type.Number({ minimum: 0 }),
});

// 文件中的数据来自外部，按条目类型校验之后才交给历史读取方。
function record<T extends SessionEntry["type"], P extends TSchema>(type: T, payload: P) {
	return Type.Object({
		schemaVersion: Type.Literal(1),
		entryId: id,
		sessionId: id,
		runId: nullableText,
		timestamp: id,
		type: Type.Literal(type),
		payload,
	});
}
const entrySchema = Compile(
	Type.Union([
		record("session_metadata", Type.Object({ metadata })),
		record(
			"message_committed",
			Type.Object({
				message,
				requestUsage: Type.Optional(tokenUsage),
				execution: Type.Optional(Type.Omit(outcome, ["toolCallId", "content", "finishedAt"])),
			}),
		),
		record(
			"run_start",
			Type.Object({
				limits: Type.Object({ maxTurns: count, maxToolCalls: count, maxDurationMs: count }),
				continuedFromRunId: Type.Optional(id),
			}),
		),
		record("run_end", Type.Object({ result: runResult })),
		record("steer_queued", Type.Object({ steer })),
		record("steer_applied", Type.Object({ steerId: id, messageId: id })),
		record("tool_intent", toolCall),
		record("tool_end", Type.Object({ result: outcome })),
		record("context_checkpoint", Type.Object({ checkpoint })),
	]),
);

interface Log {
	entries: SessionEntry[];
	ids: Set<string>;
}

function checkEntry(value: unknown, sessionId: string, log: Log): asserts value is SessionEntry {
	const line = log.entries.length + 1;
	if (typeof value === "object" && value !== null && "schemaVersion" in value && value.schemaVersion !== 1) {
		throw new Error(`会话 ${sessionId} 第 ${line} 行不支持的 schemaVersion: ${JSON.stringify(value.schemaVersion)}`);
	}
	if (!entrySchema.Check(value) || value.sessionId !== sessionId) {
		throw new Error(`会话 ${sessionId} 第 ${line} 行缺少必要字段或内容无效`);
	}
	const entry = value;
	if (
		(line === 1) !== (entry.type === "session_metadata") ||
		(entry.type === "session_metadata" && entry.payload.metadata.sessionId !== sessionId)
	) {
		throw new Error(`会话 ${sessionId} 第 ${line} 行的元数据不匹配`);
	}
	if (log.ids.has(entry.entryId)) throw new Error(`会话条目重复：${entry.entryId}`);
	if (entry.type === "context_checkpoint") {
		const { historyVersion, coveredThroughMessageId } = entry.payload.checkpoint;
		if (historyVersion !== line - 1) throw new Error(`会话 ${sessionId} 第 ${line} 行的摘要所依据的历史版本已经变化`);
		if (
			!log.entries.some(
				(previous) =>
					previous.type === "message_committed" && previous.payload.message.messageId === coveredThroughMessageId,
			)
		) {
			throw new Error(`会话 ${sessionId} 第 ${line} 行的摘要引用了未提交的消息`);
		}
	}
}

export class JsonlStore implements SessionStore {
	private readonly directory: string;
	private readonly logs = new Map<string, { size: number; mtimeMs: number; ino: number; log: Log }>();
	private readonly failedWrites = new Map<string, Error>();

	constructor(stateRoot = process.env.FISHCODE_HOME || join(homedir(), DEFAULT_STATE_DIRECTORY_NAME)) {
		this.directory = resolve(stateRoot, "sessions");
	}

	private pathFor(sessionId: string): string {
		if (!/^[a-zA-Z0-9_-]{1,128}$/.test(sessionId) || /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i.test(sessionId)) {
			throw Object.assign(new Error("无效的会话 ID"), { code: "config_error" });
		}
		return join(this.directory, `${sessionId}.jsonl`);
	}

	private async withFile<T>(
		sessionId: string,
		mode: "create" | "append" | "read",
		action: (file: FileHandle, path: string) => Promise<T>,
	): Promise<T> {
		const path = this.pathFor(sessionId);
		return fileQueue.run(path, async () => {
			const failure = this.failedWrites.get(path);
			if (failure) throw failure;
			const create = mode === "create";
			if (create) await mkdir(this.directory, { recursive: true, mode: 0o700 });
			if (!(await lstat(this.directory)).isDirectory()) throw new Error("会话目录必须是普通目录");
			if (!create) {
				const info = await lstat(path);
				if (!info.isFile() || info.nlink !== 1) throw new Error("会话日志必须是独立的普通文件");
			}
			const flags = create
				? constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY
				: mode === "append"
					? constants.O_RDWR | constants.O_APPEND
					: constants.O_RDONLY;
			const file = await open(path, flags | (constants.O_NOFOLLOW ?? 0), 0o600);
			try {
				return await action(file, path);
			} finally {
				await file.close();
			}
		});
	}

	private async load(file: FileHandle, path: string, sessionId: string, repair = true): Promise<Log> {
		const { size, mtimeMs, ino } = await file.stat();
		const cached = this.logs.get(path);
		if (cached && cached.size === size && cached.mtimeMs === mtimeMs && cached.ino === ino) return cached.log;
		const bytes = await file.readFile();
		const end = bytes.lastIndexOf(10) + 1;
		if (end === 0) throw new Error(`会话 ${sessionId} 缺少完整的元数据行`);
		const body = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, end));
		const log: Log = { entries: [], ids: new Set() };
		for (const line of body.slice(0, -1).split("\n")) {
			let value: unknown;
			try {
				value = JSON.parse(line);
			} catch (cause) {
				throw new Error(`会话 ${sessionId} 第 ${log.entries.length + 1} 行不是有效 JSON`, { cause });
			}
			checkEntry(value, sessionId, log);
			log.entries.push(value);
			log.ids.add(value.entryId);
		}
		if (end < bytes.length) {
			if (!repair) return log;
			// 先验证完整前缀，再保存原始字节；备份成功后才允许截断活动文件。
			const writable = await open(path, constants.O_RDWR | (constants.O_NOFOLLOW ?? 0));
			try {
				const current = await writable.stat();
				if (current.ino !== ino || current.size !== size || current.mtimeMs !== mtimeMs || current.nlink !== 1)
					throw new Error("恢复期间会话文件已变化");
				const backupPath = `${path}.${randomUUID()}.bak`;
				const diagnostics = `${path}.recovery.json`;
				const backups = await readBackups(diagnostics, sessionId);
				await writeFile(backupPath, bytes, { flag: "wx", mode: 0o600, flush: true });
				backups.push({
					backupFile: basename(backupPath),
					createdAt: new Date().toISOString(),
					originalBytes: bytes.length,
					retainedBytes: end,
					completeLines: log.entries.length,
				});
				await writeBackupLog(diagnostics, sessionId, backups);
				if (process.platform !== "win32") {
					const directory = await open(this.directory, "r");
					try {
						await directory.sync();
					} finally {
						await directory.close();
					}
				}
				await writable.truncate(end);
				await writable.sync();
			} finally {
				await writable.close();
			}
		}
		const committed = await file.stat();
		this.logs.set(path, { size: committed.size, mtimeMs: committed.mtimeMs, ino, log });
		return log;
	}

	private async write(
		file: FileHandle,
		path: string,
		sessionId: string,
		entries: readonly SessionEntry[],
		log: Log,
	): Promise<number> {
		// 队列独占当前日志。先校验整批；校验失败丢弃暂存的索引，下次从文件重读。
		const lines: string[] = [];
		try {
			for (const entry of entries) {
				checkEntry(entry, sessionId, log);
				lines.push(JSON.stringify(entry));
				log.entries.push(entry);
				log.ids.add(entry.entryId);
			}
		} catch (cause) {
			this.logs.delete(path);
			throw cause;
		}
		try {
			await file.writeFile(`${lines.join("\n")}\n`, "utf8");
			await file.sync();
			const { size, mtimeMs, ino } = await file.stat();
			this.logs.set(path, { size, mtimeMs, ino, log });
		} catch (cause) {
			// 可能已经写入了部分字节，本实例不能再承诺后续追加成功。
			const error = new Error(`会话 ${sessionId} 写入或刷新失败`, { cause });
			this.failedWrites.set(path, error);
			throw error;
		}
		return log.entries.length;
	}

	async create(metadata: SessionMetadata): Promise<void> {
		const entry = {
			schemaVersion: 1,
			sessionId: metadata.sessionId,
			runId: null,
			entryId: randomUUID(),
			timestamp: metadata.createdAt,
			type: "session_metadata",
			payload: { metadata: structuredClone(metadata) },
		} as const;
		const log: Log = { entries: [], ids: new Set() };
		checkEntry(entry, metadata.sessionId, log);
		await this.withFile(entry.sessionId, "create", async (file, path) => {
			await this.write(file, path, entry.sessionId, [entry], log);
		});
	}

	async readEntries(sessionId: string): Promise<readonly SessionEntry[]> {
		return this.withFile(sessionId, "read", async (file, path) =>
			structuredClone((await this.load(file, path, sessionId)).entries),
		);
	}

	async readWorkspaceRoot(sessionId: string): Promise<string> {
		return this.withFile(sessionId, "read", async (file, path) => {
			const first = (await this.load(file, path, sessionId, false)).entries[0];
			if (first?.type !== "session_metadata") throw new Error("会话缺少元数据");
			return first.payload.metadata.workspaceRoot;
		});
	}

	async listSessions(
		workspaceRoot: string,
	): Promise<readonly { sessionId: string; preview: string; lastRecordedAt: string }[]> {
		const info = await lstat(this.directory).catch((error: unknown) => {
			if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return null;
			throw error;
		});
		if (!info) return [];
		if (!info.isDirectory()) throw new Error("会话目录必须是普通目录");
		const sessions = [];
		for (const file of await readdir(this.directory, { withFileTypes: true })) {
			if (!file.isFile() || !file.name.endsWith(".jsonl")) continue;
			const sessionId = file.name.slice(0, -".jsonl".length);
			try {
				const match = await this.withFile(sessionId, "read", async (handle, path) => {
					const { entries } = await this.load(handle, path, sessionId, false);
					const first = entries[0];
					if (
						first?.type !== "session_metadata" ||
						relative(workspaceRoot, first.payload.metadata.workspaceRoot) !== ""
					)
						return null;
					const firstUser = entries.find(
						(entry) => entry.type === "message_committed" && entry.payload.message.role === "user",
					);
					const preview =
						firstUser?.type === "message_committed"
							? (firstUser.payload.message.content?.replace(/\s+/g, " ").slice(0, 72) ?? "")
							: "";
					return { sessionId, preview, lastRecordedAt: entries.at(-1)?.timestamp ?? first.timestamp };
				});
				if (match) sessions.push(match);
			} catch {
				// 单个坏日志不挡住其他会话；显式打开它时会报告原始错误。
			}
		}
		return sessions.sort(
			(a, b) => b.lastRecordedAt.localeCompare(a.lastRecordedAt) || a.sessionId.localeCompare(b.sessionId),
		);
	}

	/** 在同一个文件队列中配对并补写，重复恢复不会产生第二份结果。 */
	async recover(sessionId: string): Promise<SessionRecovery> {
		return this.withFile(sessionId, "append", async (file, path) => {
			const log = await this.load(file, path, sessionId);
			const runs = recoverRuns(log.entries);
			const { missing, hints } = recoverToolCalls(log.entries);
			const latest = (await readBackups(`${path}.recovery.json`, sessionId)).at(-1);
			if (missing.length) await this.write(file, path, sessionId, missing, log);
			const backupPath = latest ? join(this.directory, latest.backupFile) : null;
			return { backupPath, hints, ...runs };
		});
	}

	/** 版本是已提交的完整行数；版本比较和写入共用同一个文件队列。 */
	async appendBatch(entries: readonly SessionEntry[]): Promise<number> {
		const sessionId = entries[0]?.sessionId;
		if (!sessionId) throw new Error("会话批次必须包含条目");
		const copy = structuredClone(entries);
		return this.withFile(sessionId, "append", async (file, path) => {
			const log = await this.load(file, path, sessionId);
			return this.write(file, path, sessionId, copy, log);
		});
	}

	appendCommitted(entry: SessionEntry): Promise<number> {
		return this.appendBatch([entry]);
	}

	async append(entry: SessionEntry): Promise<void> {
		await this.appendCommitted(entry);
	}
}

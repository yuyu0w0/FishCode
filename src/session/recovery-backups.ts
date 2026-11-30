import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, rename, rm } from "node:fs/promises";
import { Type } from "typebox";
import { Compile } from "typebox/compile";

interface BackupRecord {
	backupFile: string;
	createdAt: string;
	originalBytes: number;
	retainedBytes: number;
	completeLines: number;
}

const size = Type.Integer({ minimum: 0 });
const schema = Compile(
	Type.Object({
		sessionId: Type.String(),
		backups: Type.Array(
			Type.Object({
				backupFile: Type.String(),
				createdAt: Type.String(),
				originalBytes: size,
				retainedBytes: size,
				completeLines: size,
			}),
		),
	}),
);
const uuidBackup = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.bak$/;

export async function readBackups(path: string, sessionId: string): Promise<BackupRecord[]> {
	const info = await lstat(path).catch((error: unknown) => {
		if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return null;
		throw error;
	});
	if (!info) return [];
	if (!info.isFile() || info.nlink !== 1) throw new Error(`恢复诊断文件必须是独立的普通文件：${path}`);
	const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
	try {
		const value: unknown = JSON.parse(await file.readFile("utf8"));
		const prefix = `${sessionId}.jsonl.`;
		if (
			!schema.Check(value) ||
			value.sessionId !== sessionId ||
			!value.backups.every(
				(record) =>
					record.backupFile.startsWith(prefix) &&
					uuidBackup.test(record.backupFile.slice(prefix.length)) &&
					record.retainedBytes < record.originalBytes,
			)
		) {
			throw new Error(`恢复诊断内容无效：${path}`);
		}
		return value.backups;
	} finally {
		await file.close();
	}
}

/** 调用方持有会话文件队列；先完整替换诊断文件，再缩短活动日志。 */
export async function writeBackupLog(path: string, sessionId: string, backups: readonly BackupRecord[]): Promise<void> {
	const temporary = `${path}.${randomUUID()}.tmp`;
	const file = await open(temporary, "wx", 0o600);
	try {
		try {
			await file.writeFile(`${JSON.stringify({ sessionId, backups })}\n`);
			await file.sync();
		} finally {
			await file.close();
		}
		await rename(temporary, path);
	} catch (cause) {
		await rm(temporary, { force: true });
		throw cause;
	}
}

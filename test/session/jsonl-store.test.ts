import { type FileHandle, mkdir, mkdtemp, open, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { JsonlStore } from "../../src/session/jsonl-store.ts";
import type { SessionEntry, SessionMetadata } from "../../src/shared/sessions.ts";

const timestamp = "2026-11-29T00:00:00.000Z";
const metadata: SessionMetadata = {
	sessionId: "s1",
	schemaVersion: 1,
	workspaceRoot: "/project",
	createdAt: timestamp,
	updatedAt: timestamp,
};
let directory: string;
let store: JsonlStore;
let file: string;

function request(index: number): SessionEntry {
	return {
		type: "message_committed",
		entryId: String(index),
		sessionId: "s1",
		schemaVersion: 1,
		runId: "r1",
		timestamp,
		payload: {
			message: {
				role: "assistant",
				messageId: `m${index}`,
				createdAt: timestamp,
				content: null,
				reasoningContent: null,
				toolCalls: [
					{
						toolCallId: `call-${index}`,
						toolName: "write",
						argumentsJson: JSON.stringify({ content: "甲\n乙".repeat(500) }),
					},
				],
			},
		},
	};
}

beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), "fish-jsonl-"));
	vi.stubEnv("FISHCODE_HOME", directory);
	store = new JsonlStore();
	file = join(directory, "sessions", "s1.jsonl");
});
afterEach(async () => {
	await rm(directory, { recursive: true, force: true });
});

it("排队创建及追加；每条记录占一行，重新打开保留调用顺序", async () => {
	const entries = Array.from({ length: 24 }, (_, i) => request(i));
	await Promise.all([store.create(metadata), ...entries.map((entry) => store.append(entry))]);
	const contents = await readFile(file, "utf8");
	expect(contents.endsWith("\n")).toBe(true);
	expect(contents.trimEnd().split("\n")).toHaveLength(25);
	const [header, ...rest] = await new JsonlStore(directory).readEntries("s1");
	expect(header).toMatchObject({ type: "session_metadata", runId: null, payload: { metadata } });
	expect(rest).toEqual(entries);
	await expect(store.create(metadata)).rejects.toThrow();
	expect(await readFile(file, "utf8")).toBe(contents);
});

it.each(["../escape", "..\\escape", "x/y", "C:relative", "NUL", ""])("拒绝无效会话 ID %j", async (sessionId) => {
	await expect(store.create({ ...metadata, sessionId })).rejects.toThrow();
	await expect(store.readEntries(sessionId)).rejects.toThrow();
});

it("拒绝经 sessions 目录链接写到状态根外", async () => {
	const root = join(directory, "state");
	const outside = join(directory, "outside");
	await mkdir(root);
	await mkdir(outside);
	await symlink(outside, join(root, "sessions"), "junction");
	await expect(new JsonlStore(root).create(metadata)).rejects.toThrow();
	await expect(readFile(join(outside, "s1.jsonl"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("缺失的文件不会被追加操作隐式重建", async () => {
	await store.create(metadata);
	await rename(file, `${file}.saved`);
	await expect(store.append(request(1))).rejects.toThrow();
	await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
});

it("刷新失败时拒绝当前和已排队的助手消息，其他会话仍可保存", async () => {
	await store.create(metadata);
	const probe = await open(file, "r");
	const prototype: FileHandle = Object.getPrototypeOf(probe);
	await probe.close();
	vi.spyOn(prototype, "sync").mockRejectedValueOnce(new Error("设备刷新失败"));
	const results = await Promise.allSettled([store.append(request(1)), store.append(request(2))]);
	expect(results.map((result) => result.status)).toEqual(["rejected", "rejected"]);
	expect(await readFile(file, "utf8")).not.toContain('"call-2"');
	await store.create({ ...metadata, sessionId: "another" });
	expect(await store.readEntries("another")).toHaveLength(1);
});

it.each(['{"type":"model_delta"}\n', '{"schemaVersion":2}\n', '坏行\n{"半行"'])(
	"读取和续写在损坏的行停止，保留原文件",
	async (tail) => {
		await store.create(metadata);
		const damaged = (await readFile(file, "utf8")) + tail;
		await writeFile(file, damaged);
		const reopened = new JsonlStore(directory);
		await expect(reopened.readEntries("s1")).rejects.toThrow();
		await expect(reopened.append(request(1))).rejects.toThrow();
		expect(await readFile(file, "utf8")).toBe(damaged);
	},
);

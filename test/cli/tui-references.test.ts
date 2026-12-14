import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { RUN_DEFAULTS } from "../../src/config/defaults.ts";
import { JsonlStore } from "../../src/session/jsonl-store.ts";
import { answer, launchTui } from "../helpers/tui-cli.ts";

let root: string;
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "fish-references-"));
	await writeFile(join(root, "name"), "plain-target");
	await writeFile(join(root, "@name"), "literal-target");
});
afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

it.each([false, true])("中断会话续接先核查原调用所指文件，启用引用 %s", async (references) => {
	const store = new JsonlStore(join(root, "state"));
	const timestamp = new Date().toISOString();
	const sessionId = "incomplete";
	await store.create({
		sessionId,
		schemaVersion: 1,
		workspaceRoot: await realpath(root),
		createdAt: timestamp,
		updatedAt: timestamp,
	});
	const common = { schemaVersion: 1, sessionId, runId: "old", timestamp } as const;
	await store.appendBatch([
		{
			...common,
			entryId: "start",
			type: "run_start",
			payload: { limits: RUN_DEFAULTS, ...(references ? { pathReferences: true as const } : {}) },
		},
		{
			...common,
			entryId: "prompt",
			type: "message_committed",
			payload: { message: { role: "user", messageId: "prompt", createdAt: timestamp, content: "写入文件" } },
		},
		{
			...common,
			entryId: "assistant",
			type: "message_committed",
			payload: {
				message: {
					...answer("").message,
					toolCalls: [
						{
							toolCallId: "call",
							toolName: "write",
							argumentsJson: JSON.stringify({ path: "@name", content: "never replay" }),
						},
					],
				},
			},
		},
	]);
	const { screen, visible, model, exit } = await launchTui(root, [() => answer()], ["--session", sessionId]);
	try {
		screen.send("/continue\r");
		await visible("任务结束");
		const verified = model.requests[0]?.messages.at(-1)?.content;
		expect(verified).toContain(references ? "plain-target" : "literal-target");
		expect(verified).not.toContain(references ? "literal-target" : "plain-target");
	} finally {
		await exit();
	}
});

it("模型按需读取同名引用，编辑与写入定位真实文件，Bash 参数保留 @", async () => {
	const calls = [
		["read", { path: "@name" }],
		["read", { path: "./@name" }],
		["edit", { path: "@./@name", edits: [{ oldText: "literal-target", newText: "edited" }] }],
		["write", { path: '@"中文 文件"', content: "saved" }],
		["read", { path: '@"中文 文件"' }],
		["bash", { command: "printf '%s' @name" }],
	] as const;
	const toolCalls = calls.map(([toolName, args], i) => ({
		toolCallId: String(i),
		toolName,
		argumentsJson: JSON.stringify(args),
	}));
	const response = answer("");
	const { screen, model, visible, exit } = await launchTui(root, [
		() => ({ ...response, finishReason: "tool_calls", message: { ...response.message, toolCalls } }),
		() => answer(),
	]);
	try {
		screen.send("阅读 @name 和 @./@name 后编辑\r");
		await visible("任务结束");
		const outputs = model.requests[1]?.messages.filter((m) => m.role === "tool").map((m) => m.content);
		expect(outputs?.[0]).toContain("plain-target");
		expect(outputs?.[1]).toContain("literal-target");
		expect(outputs?.[4]).toContain("saved");
		expect(outputs?.[5]).toContain("@name");
		expect(await readFile(join(root, "name"), "utf8")).toBe("plain-target");
		expect(await readFile(join(root, "@name"), "utf8")).toBe("edited");
		expect(await readFile(join(root, "中文 文件"), "utf8")).toBe("saved");
		expect(model.requests[0]?.messages[0]?.content).toContain("@./@名称");
	} finally {
		await exit();
	}
}, 15000);

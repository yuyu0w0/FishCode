import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { Conversation } from "../../src/cli/assistant-reply.ts";
import { RUN_DEFAULTS } from "../../src/config/defaults.ts";
import { answer, batch, launchTui } from "../helpers/tui-cli.ts";

let root: string;
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "fish-tools-"));
});
afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

it("乱序完成的 Read 保留启动顺序，详情开关同时影响现有和后续卡片", () => {
	const conversation = new Conversation("offline-key", (text) => text);
	conversation.open("s");
	const common = { sessionId: "s", runId: "r", timestamp: new Date().toISOString() };
	let seq = 0;
	conversation.accept({ ...common, seq: ++seq, type: "run_start", payload: { limits: RUN_DEFAULTS } });
	for (const path of ["first", "second"]) {
		conversation.accept({
			...common,
			seq: ++seq,
			type: "tool_start",
			payload: { toolName: "read", toolCallId: path, path, offset: 2, limit: 10 },
		});
		if (path === "first") conversation.toggleTools();
	}
	expect(conversation.render(100).join("\n")).toContain("Read first · 从第 2 行，最多 10 行 · 执行中");
	for (const path of ["second", "first"]) {
		conversation.accept({
			...common,
			seq: ++seq,
			type: "tool_end",
			payload: {
				result: {
					toolName: "read",
					toolCallId: path,
					status: "success",
					sideEffectStatus: "none",
					error: null,
					content: `${path}（第 2–7 行）\n2\n3\n4\n5\n6\n${path}-end`,
					details: { path, startLine: 2, endLine: 7 },
					startedAt: common.timestamp,
					finishedAt: common.timestamp,
				},
			},
		});
	}
	expect(conversation.render(100).join("\n")).toMatch(/Read first.*first-end.*Read second.*second-end/s);
	conversation.toggleTools();
	expect(conversation.render(100).join("\n")).not.toContain("-end");
});

it("写入取消后只展示实际创建的目录和文件，不将请求行数计为已写入", () => {
	const conversation = new Conversation("offline-key", (text) => text);
	conversation.open("s");
	const common = { sessionId: "s", runId: "r", timestamp: new Date().toISOString() };
	conversation.accept({ ...common, seq: 1, type: "run_start", payload: { limits: RUN_DEFAULTS } });
	conversation.accept({
		...common,
		seq: 2,
		type: "tool_end",
		payload: {
			result: {
				toolCallId: "w",
				toolName: "write",
				status: "cancelled",
				sideEffectStatus: "applied",
				content: "写入已取消",
				details: { path: "dir/file", operation: "create", parentsCreated: true, fileCreated: true, bytesWritten: null },
				error: { code: "cancelled", message: "写入已取消", retryable: false, details: null },
				startedAt: common.timestamp,
				finishedAt: common.timestamp,
			},
		},
	});
	const text = conversation.render(100).join("\n");
	expect(text).toContain("已创建父目录");
	expect(text).toContain("已创建文件");
	expect(text).not.toMatch(/\d+ 行|\d+ 字节/);
});

it("短 Read 和 Bash 结果默认只显示工具摘要，Ctrl+O 展开后可再次收起", async () => {
	await writeFile(join(root, "sample.txt"), "read-private");
	const { screen, visible, model, exit } = await launchTui(root, [
		batch(["read", { path: "sample.txt" }], ["bash", { command: "printf 'bash-%s' private" }]),
		() => answer(),
	]);
	try {
		screen.send("检查\r");
		await visible("任务结束");
		expect(screen.text).toContain("Read sample.txt · 成功 · Ctrl+O 展开");
		expect(screen.text).toContain("Bash printf 'bash-%s' private · 成功 · Ctrl+O 展开");
		expect(screen.output).not.toMatch(/read-private|bash-private/);
		const results = model.requests[1]?.messages.filter((message) => message.role === "tool");
		expect(results?.map((message) => message.content)).toEqual([
			expect.stringContaining("read-private"),
			expect.stringContaining("bash-private"),
		]);
		screen.key("\x0f");
		await visible("Ctrl+O 折叠");
		await visible("read-private");
		await visible("bash-private");
		screen.key("\x0f");
		await visible("Ctrl+O 展开");
		expect(screen.text).not.toMatch(/read-private|bash-private/);
	} finally {
		await exit();
	}
}, 15000);

it("无输出命令和超限日志默认折叠，展开后能回看退出信息和日志位置", async () => {
	const { screen, visible, exit } = await launchTui(root, [
		batch(["bash", { command: "true" }], ["bash", { command: "printf 'row%04d\\n' {1..2010}" }]),
		() => answer(),
	]);
	try {
		screen.send("日志\r");
		await visible("任务结束");
		expect(screen.text).toContain("Bash true · 成功 · Ctrl+O 展开");
		expect(screen.output).not.toMatch(/row2010|row1011|完整日志/);
		screen.key("\x0f");
		await visible("row1999");
		expect(screen.text).toContain("Bash true · 成功 · 退出码 0");
		expect(screen.text).toContain("输出已截断");
		expect(screen.text).toContain("row2010");
		expect(screen.text).toContain("row1011");
		expect(screen.text).not.toContain("row0001");
		const log = screen.text.replace(/ *\n/g, "").match(/完整日志：(.+?\.log)/u)?.[1];
		if (!log) throw new Error("缺少完整日志");
		try {
			const content = await readFile(log, "utf8");
			expect(content.startsWith("row0001\n")).toBe(true);
			expect(content.endsWith("row2010\n")).toBe(true);
		} finally {
			await rm(log);
		}
		screen.key("\x0f");
		await visible("Ctrl+O 展开");
	} finally {
		await exit();
	}
}, 20000);

it.each(["取消", "超时"])(
	"Bash %s 时展示停止原因并保留未知副作用",
	async (action) => {
		const { screen, visible, exit } = await launchTui(root, [
			batch(["bash", { command: "printf 'started%s' now; sleep 10", timeout: action === "超时" ? 1 : 15 }]),
		]);
		try {
			screen.send("检查\r");
			if (action === "取消") {
				await visible("Ctrl+O 展开");
				screen.key("\x0f");
				await visible("startednow");
				screen.key("\x03");
			}
			await visible("任务结束");
			if (action === "超时") {
				expect(screen.text).toContain("副作用未知");
				screen.key("\x0f");
				await visible("Ctrl+O 折叠");
			}
			expect(screen.text).toContain(action === "取消" ? "Bash 命令已取消" : "Bash 命令超时");
			expect(screen.text.replace(/ *\n/g, "")).toContain("副作用未知");
		} finally {
			await exit();
		}
	},
	20000,
);

it("Bash 末尾预览覆盖旧预览，保留编辑并显示实际退出码", async () => {
	const command = [
		"printf '%s\\n' offline-key; printf 'phase%s\\n' 1",
		"while [ ! -f second ]; do sleep 0.05; done",
		"sleep 0.15; printf 'phase%s\\n' 2",
		"while [ ! -f release ]; do sleep 0.05; done; exit 9",
	].join("\n");
	const { screen, visible, model, exit } = await launchTui(root, [
		batch(["bash", { command, timeout: 12 }]),
		() => answer(),
	]);
	try {
		screen.send("执行\r");
		await visible("Ctrl+O 展开");
		expect(screen.output).not.toContain("phase1");
		screen.key("\x0f");
		await visible("phase1");
		expect(screen.text).toContain("Bash printf");
		screen.resize(54, 16);
		screen.send("保留接口\r");
		await visible("待应用：保留接口");
		screen.send("草稿");
		await writeFile(join(root, "second"), "");
		await visible("phase2");
		expect(screen.text.match(/phase1/g)).toHaveLength(1);
		expect(screen.text).toContain("草稿");
		screen.resize(100, 30);
		await writeFile(join(root, "release"), "");
		await visible("任务结束");
		expect(model.requests[1]?.messages.filter((m) => m.content === "保留接口")).toHaveLength(1);
		expect(screen.text.match(/保留接口/g)).toHaveLength(1);
		expect(screen.text).toMatch(/失败 · 退出码 9 · 耗时 \d+ ms/);
		expect(screen.output).not.toContain("offline-key");
	} finally {
		await exit();
	}
}, 20000);

it("超出预算时只有结束事件，未启动的写入不显示为已创建", async () => {
	await mkdir(join(root, "state"));
	await writeFile(join(root, "state/settings.json"), JSON.stringify({ run: { maxToolCalls: 0 } }));
	const { screen, visible, exit } = await launchTui(root, [batch(["write", { path: "absent", content: "secret" }])]);
	try {
		screen.send("写文件\r");
		await visible("任务结束");
		expect(screen.text).toContain("Write · 未启动 · 无副作用");
		expect(screen.text).not.toMatch(/执行中|secret/);
		await expect(readFile(join(root, "absent"))).rejects.toMatchObject({ code: "ENOENT" });
	} finally {
		await exit();
	}
});

it("并行读取后按实际结果展示范围、新建行数和编辑差异，跨运行复用标识不会覆盖旧卡片", async () => {
	await writeFile(join(root, "one"), "skip\nfirst\nsecond\n");
	await writeFile(join(root, "two"), "offline-key\n");
	const { screen, visible, exit } = await launchTui(root, [
		batch(["read", { path: "one", offset: 2, limit: 10 }], ["read", { path: "two" }]),
		batch(
			["write", { path: "out", content: "before\nend\n" }],
			["edit", { path: "out", edits: [{ oldText: "before", newText: "after" }] }],
		),
		() => answer(),
		batch(["write", { path: "out", content: "should not appear" }]),
		() => answer("再次完成"),
	]);
	try {
		screen.send("检查\r");
		await visible("任务结束");
		screen.send("再试\r");
		await visible("再次完成");
		expect(screen.text).toContain("Read one · 成功 · Ctrl+O 展开");
		expect(screen.text).toContain("Read two · 成功 · Ctrl+O 展开");
		expect(screen.text).toContain("Write out · 成功 · 创建 2 行");
		expect(screen.text).toContain("Edit out · 成功");
		expect(screen.text).toContain("Write out · 失败 · 无副作用");
		expect(screen.output).not.toMatch(/offline-key|should not appear/);
		expect(await readFile(join(root, "out"), "utf8")).toBe("after\nend\n");
		screen.key("\x0f");
		await visible("-before");
		expect(screen.text).toContain("Read one · 成功 · 第 2–3 行");
		expect(screen.text).toContain("Read two · 成功 · 第 1–1 行");
		expect(screen.text).toContain("+after");
	} finally {
		await exit();
	}
});

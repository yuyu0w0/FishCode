import { spawnSync } from "node:child_process";
import { cp, mkdtemp, readdir, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { runCli } from "../../src/cli/main.ts";
import type { ModelResponse } from "../../src/model/types.ts";
import { resolveBash } from "../../src/platform/process-runner.ts";
import { JsonlStore } from "../../src/session/jsonl-store.ts";
import type { ToolCall } from "../../src/shared/messages.ts";
import { type ModelStep, ScriptedModel } from "../helpers/scripted-model.ts";
import { SimulatedTerminal } from "../helpers/simulated-terminal.ts";
import { waitForText } from "../helpers/tui-cli.ts";

const fixture = fileURLToPath(new URL("../fixtures/coding-loop/", import.meta.url));
const source = "src/sum-prices.mjs";
const existingTest = "test/sum-prices.test.mjs";
const regressionTest = "test/sum-prices.regression.test.mjs";
const brokenReturn = "return prices.slice(1).reduce((total, price) => total + price, 0);";
const firstAttempt = [
	"const first = prices.shift() ?? 0;",
	"\treturn prices.reduce((total, price) => total + price, first);",
].join("\n");
const fixedReturn = "return prices.reduce((total, price) => total + price, 0);";
const regressionTitle = "sumPrices 保留原数组";
const regression = [
	'import assert from "node:assert/strict";',
	'import test from "node:test";',
	'import { sumPrices } from "../src/sum-prices.mjs";',
	"",
	`test("${regressionTitle}", () => {`,
	"\tconst prices = [2, 3];",
	"\tassert.equal(sumPrices(prices), 5);",
	"\tassert.deepEqual(prices, [2, 3]);",
	"});",
	"",
].join("\n");

function print(text: string) {
	process.stdout.write(text);
}

function plannedCall(
	toolCallId: string,
	toolName: string,
	args: object,
	expectedOutput: string | RegExp,
	exitCode?: number,
) {
	const call: ToolCall = { toolCallId, toolName, argumentsJson: JSON.stringify(args) };
	return { call, expectedOutput, exitCode };
}

function runNodeTests(label: string, cwd: string, paths: readonly string[]) {
	const args = ["--test", "--test-reporter=tap", ...paths];
	print(`\n[${label}] node ${args.join(" ")}\n`);
	const result = spawnSync(process.execPath, args, { cwd, encoding: "utf8", timeout: 10_000, windowsHide: true });
	print(result.stdout ?? "");
	print(result.stderr ?? "");
	if (result.error) throw result.error;
	print(`[${label}] 退出码 ${result.status}\n`);
	return result;
}

type EntryMode = "--prompt" | "TUI";

// #17
it.each<EntryMode>(["--prompt", "TUI"])("%s 完成定位、写测试、修改、失败、修复和验收", runCodingLoop, 45_000);

async function runCodingLoop(mode: EntryMode) {
	const root = await realpath(await mkdtemp(join(tmpdir(), "fishcode-coding-loop-")));
	try {
		await cp(fixture, root, { recursive: true });
		const workspace = join(root, "workspace");
		const state = join(root, "state");
		const prompt = await readFile(join(root, "task.md"), "utf8");
		const screen = mode === "TUI" ? new SimulatedTerminal() : undefined;
		const initialTest = await readFile(join(workspace, existingTest), "utf8");
		const bash = await resolveBash({ configuredPath: process.env.FISHCODE_BASH_PATH ?? null });
		const node = process.execPath.replaceAll("\\", "/").replaceAll("'", "'\\''");
		const check = `'${node}' --test --test-reporter=tap ${existingTest} ${regressionTest}`;
		print(`[编码任务]\n${prompt}\n`);
		const baseline = runNodeTests("基线检查", workspace, [existingTest]);
		expect(baseline.status).toBe(1);
		expect(baseline.stdout).toContain("计入第一项价格");
		expect(baseline.stdout).toMatch(/3 !== 5/);

		const steps = [
			plannedCall("locate", "bash", { command: "find src -type f" }, source, 0),
			plannedCall("read-original", "read", { path: screen ? `@${source}` : source }, brokenReturn),
			plannedCall("write-regression", "write", { path: regressionTest, content: regression }, regressionTest),
			plannedCall(
				"edit-first",
				"edit",
				{ path: source, edits: [{ oldText: brokenReturn, newText: firstAttempt }] },
				"prices.shift()",
			),
			plannedCall("checks-before-fix", "bash", { command: check }, /not ok \d+ - sumPrices 保留原数组/, 1),
			plannedCall("read-after-failure", "read", { path: source }, "prices.shift()"),
			plannedCall(
				"edit-final",
				"edit",
				{ path: source, edits: [{ oldText: firstAttempt, newText: fixedReturn }] },
				fixedReturn,
			),
			plannedCall("checks-after-fix", "bash", { command: check }, "# fail 0", 0),
		];
		const answer = "已修复求和缺陷并补充了原数组不变的回归测试，项目测试全部通过。";
		const stepsIncludingAnswer = [...steps.map(({ call }) => call), null];
		const script: ModelStep[] = stepsIncludingAnswer.map((call, index) => async (request, options) => {
			const previous = steps[index - 1];
			if (previous) {
				const result = request.messages.at(-1);
				expect(result?.role).toBe("tool");
				if (result?.role !== "tool") throw new Error("模型请求缺少上一轮工具结果");
				print(`\n[工具结果 ${result.toolCallId}]\n${result.content}\n`);
				expect(result.toolCallId).toBe(previous.call.toolCallId);
				expect(result.content).toMatch(previous.expectedOutput);
				if (previous.exitCode === 1) expect(result.content).toContain("# fail 1");
				if (previous.exitCode !== undefined) expect(result.content).toContain(`Bash 退出码 ${previous.exitCode}`);
			}
			if (call) {
				print(`\n[固定模型 第 ${index + 1} 轮] ${call.toolName} (${call.toolCallId}) ${call.argumentsJson}\n`);
			} else {
				print(`\n[固定模型 第 ${index + 1} 轮] 最终答复\n`);
				await options.onEvent?.({
					type: "model_delta",
					payload: { requestId: request.requestId, attemptId: "offline", channel: "content", text: answer },
				});
			}
			return {
				message: {
					role: "assistant",
					messageId: `offline-${index + 1}`,
					createdAt: "2026-12-01T00:00:00.000Z",
					content: call ? null : answer,
					reasoningContent: null,
					toolCalls: call ? [call] : [],
				},
				finishReason: call ? "tool_calls" : "stop",
				usage: {
					inputTokens: null,
					outputTokens: null,
					totalTokens: null,
					cacheHitTokens: null,
					cacheMissTokens: null,
				},
				usageIncomplete: true,
			} satisfies ModelResponse;
		});
		const model = new ScriptedModel(script);
		const args = ["--workspace", workspace];
		if (!screen) args.push("--prompt", prompt);
		const result = runCli(args, {
			env: {
				FISHCODE_HOME: state,
				FISHCODE_BASH_PATH: bash,
				DEEPSEEK_API_KEY: "offline-fixture-key",
				DEEPSEEK_MODEL: "deepseek-flash",
				DEEPSEEK_CONTEXT_WINDOW: "32000",
				DEEPSEEK_THINKING: "disabled",
			},
			model,
			terminal: !!screen,
			...(screen && { tuiTerminal: screen }),
			write: print,
			writeError: print,
		});
		if (screen) {
			const visible = waitForText(screen, 15000);
			try {
				await visible("空闲");
				screen.send("修复 @src/sum");
				await visible(`→ ${source}`);
				screen.key("\r");
				await visible(`修复 @${source}`);
				expect(model.requests).toHaveLength(0);
				screen.key(`\x1b[200~\n${prompt}\x1b[201~`);
				screen.key("\r");
				await visible("任务结束");
				expect(model.requests[0]?.messages.at(-1)?.content).toBe(`修复 @${source}\n${prompt}`);
				expect(JSON.stringify(model.requests[0])).not.toContain(brokenReturn);
				expect(screen.text).toContain(`Read ${source} · 成功`);
				expect(screen.text).toContain(`Write ${regressionTest} · 成功`);
				expect(screen.text.match(/Edit src\/sum-prices\.mjs · 成功/g)).toHaveLength(2);
				expect(screen.text).toContain(answer);
				screen.key("\x0f");
				await visible("# fail 0");
				const text = screen.text.replace(/ *\n/g, "");
				expect(text).toMatch(/失败 · 退出码 1.*not ok \d+ - sumPrices 保留原数组.*成功 · 退出码 0/);
				expect(text).toContain("prices.shift()");
				expect(screen.text.split("\n").map((line) => line.trimEnd().replace(/^\+\s+/, "+"))).toContain(
					`+${fixedReturn}`,
				);
			} finally {
				if (screen.active) screen.send("\x03\x04");
				await result;
			}
			expect(screen.active).toBe(false);
			expect(screen.cursorVisible).toBe(true);
		}
		const exitCode = await result;
		print(`[FishCode] 退出码 ${exitCode}\n`);
		expect(exitCode).toBe(0);
		expect(model.requests).toHaveLength(stepsIncludingAnswer.length);

		const store = new JsonlStore(state);
		const [session] = await store.listSessions(workspace);
		expect(session).toBeDefined();
		if (!session) throw new Error("没有找到闭环会话");
		const entries = await store.readEntries(session.sessionId);
		const loggedCalls = entries.flatMap((entry) =>
			entry.type === "message_committed" && entry.payload.message.role === "assistant"
				? entry.payload.message.toolCalls
				: [],
		);
		const loggedResults = entries.flatMap((entry) =>
			entry.type === "message_committed" && entry.payload.message.role === "tool"
				? [{ id: entry.payload.message.toolCallId, execution: entry.payload.execution }]
				: [],
		);
		expect(loggedCalls).toEqual(steps.map(({ call }) => call));
		expect(loggedResults.map(({ id }) => id)).toEqual(steps.map(({ call }) => call.toolCallId));
		for (const [index, step] of steps.entries()) {
			const execution = loggedResults[index]?.execution;
			expect(execution?.status).toBe(step.exitCode === 1 ? "error" : "success");
			if (step.exitCode !== undefined) expect(execution?.details?.exitCode).toBe(step.exitCode);
		}
		expect(entries.at(-1)).toMatchObject({
			type: "run_end",
			payload: { result: { stopReason: "model_stop", finalMessageId: `offline-${script.length}` } },
		});
		print(`[会话验收] ${session.sessionId}，${loggedCalls.length} 个调用和结果全部配对，已保存 run_end\n`);

		const projectChecks = runNodeTests("独立重跑项目测试", workspace, [existingTest, regressionTest]);
		expect(projectChecks.status).toBe(0);
		const acceptance = runNodeTests("独立验收", root, ["acceptance/verify.mjs"]);
		expect(acceptance.status).toBe(0);
		expect(await readFile(join(workspace, source), "utf8")).toContain(fixedReturn);
		expect(await readFile(join(workspace, existingTest), "utf8")).toBe(initialTest);
		expect(await readFile(join(workspace, regressionTest), "utf8")).toBe(regression);
		expect((await readdir(workspace)).sort()).toEqual(["src", "test"]);
		expect(await readdir(join(workspace, "src"))).toEqual(["sum-prices.mjs"]);
		expect((await readdir(join(workspace, "test"))).sort()).toEqual([
			"sum-prices.regression.test.mjs",
			"sum-prices.test.mjs",
		]);
		print(`[文件验收] 已修改 ${source}，已新增 ${regressionTest}，已有测试保持原样\n`);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

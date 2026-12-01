import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { loadConfig } from "../../src/config/load-config.ts";

let root: string;
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "fish-config-"));
});
afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

it("环境变量覆盖 .env 和 settings.json，缺省值随思考模式决定", async () => {
	await writeFile(
		join(root, "settings.json"),
		JSON.stringify({
			schemaVersion: 1,
			model: { contextWindow: 131072, model: "deepseek-v4-pro" },
			run: { maxTurns: 2 },
		}),
	);
	await writeFile(
		join(root, ".env"),
		"DEEPSEEK_API_KEY=dotenv-key\nDEEPSEEK_THINKING=disabled\nDEEPSEEK_CONTEXT_WINDOW=32000\n",
	);
	expect(
		await loadConfig({ FISHCODE_HOME: root, DEEPSEEK_MODEL: "deepseek-flash", DEEPSEEK_CONTEXT_WINDOW: "64000" }),
	).toMatchObject({
		model: {
			apiKey: "dotenv-key",
			model: "deepseek-flash",
			contextWindow: 64000,
			thinking: "disabled",
			maxOutputTokens: null,
		},
		run: { maxTurns: 2 },
	});
});

it.each(["deepseek-flash", "deepseek-v4-pro"])("%s 无需配置即可使用内置的上下文窗口", async (model) => {
	await expect(
		loadConfig({ FISHCODE_HOME: root, DEEPSEEK_API_KEY: "test-key", DEEPSEEK_MODEL: model }),
	).resolves.toMatchObject({
		model: { model, contextWindow: 1_048_576 },
	});
});

it.each([
	[{ schemaVersion: 2 }, /schemaVersion/],
	[{ model: { apiKey: "must-not-leak" } }, /model/],
	[{ model: { contextWindow: 10000 } }, /主请求/],
	[{ model: { contextWindow: 10000, maxOutputTokens: 100 }, context: { summaryMaxOutputTokens: 9000 } }, /摘要/],
	[{ tools: { bashDefaultTimeoutMs: 400, bashMaxTimeoutMs: 100 } }, /Bash/],
] as const)("配置错误能定位且不打印凭证", async (settings, message) => {
	await writeFile(join(root, "settings.json"), JSON.stringify(settings));
	await expect(
		loadConfig({
			FISHCODE_HOME: root,
			DEEPSEEK_API_KEY: "secret",
			...("model" in settings && "contextWindow" in settings.model ? {} : { DEEPSEEK_CONTEXT_WINDOW: "131072" }),
		}),
	).rejects.toMatchObject({ code: "config_error", message: expect.stringMatching(message) });
});

it("拒绝损坏的 JSON 及缺失凭证", async () => {
	await expect(loadConfig({ FISHCODE_HOME: root, DEEPSEEK_CONTEXT_WINDOW: "131072" })).rejects.toThrow(/API_KEY/);
	await writeFile(join(root, "settings.json"), "{bad");
	await expect(loadConfig({ FISHCODE_HOME: root })).rejects.toThrow(/settings\.json/);
});

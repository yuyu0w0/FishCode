import assert from "node:assert/strict";
import { MODEL_DEFAULTS } from "../../src/config/defaults.ts";
import { Compactor } from "../../src/context/compactor.ts";
import { DeepSeekClient } from "../../src/model/deepseek-client.ts";
import type { HistorySnapshot } from "../../src/shared/context.ts";

const apiKey = process.env.DEEPSEEK_API_KEY?.trim();
assert.ok(apiKey, "请通过 run-compactor-smoke.ps1 输入 DeepSeek API Key");
const model = process.env.DEEPSEEK_MODEL || MODEL_DEFAULTS.model;
assert.ok(
	model === "deepseek-flash" || model === "deepseek-v4-pro",
	"DEEPSEEK_MODEL 必须是 deepseek-flash 或 deepseek-v4-pro",
);

const createdAt = new Date().toISOString();
const snapshot: HistorySnapshot = {
	sessionId: "compactor-smoke",
	historyVersion: 8,
	checkpoint: {
		checkpointId: "old-checkpoint",
		historyVersion: 2,
		createdAt,
		coveredThroughMessageId: "old-answer",
		summary: "保留公开接口，下一步检查会话恢复。",
	},
	messages: [
		{ role: "user", messageId: "old-user", content: "先确认公开接口范围。", createdAt },
		{
			role: "assistant",
			messageId: "old-answer",
			content: "公开接口保持原样。",
			reasoningContent: null,
			toolCalls: [],
			createdAt,
		},
		{ role: "user", messageId: "user", content: "修复 src/session/recover.ts 的会话恢复问题。", createdAt },
		{
			role: "assistant",
			messageId: "tool-request",
			content: null,
			reasoningContent: null,
			createdAt,
			toolCalls: [{ toolCallId: "check", toolName: "bash", argumentsJson: '{"command":"npm run check"}' }],
		},
		{
			role: "tool",
			messageId: "tool-result",
			toolCallId: "check",
			createdAt,
			content: "Bash 退出码 1\nERR_CHECKPOINT_MISSING: checkpoint 恢复失败",
		},
		{
			role: "assistant",
			messageId: "answer",
			content: "检查失败，尚未修复。",
			reasoningContent: null,
			toolCalls: [],
			createdAt,
		},
		{ role: "user", messageId: "pending", content: "修复后重新验证，这条用户原文由主请求保留。", createdAt },
	],
};

// 只发送固定合成夹具，16K 是本次测试的本地输入预算配置。
const compactor = new Compactor(new DeepSeekClient({ apiKey }), { contextWindow: 16_384 });
const draft = await compactor.summarize({
	snapshot,
	coveredThroughMessageId: "answer",
	model,
	focus: "保留精确的验证命令、退出码和错误标识。",
	signal: new AbortController().signal,
});
const { summary, ...diagnostics } = draft;
console.log(JSON.stringify({ model, ...diagnostics }, null, 2));
console.log(summary);
assert.equal(draft.summaryCalls, 1);
assert.ok(summary.includes("npm run check"), "摘要丢失了验证命令");
assert.ok(summary.includes("ERR_CHECKPOINT_MISSING"), "摘要丢失了错误标识");
console.log("真实摘要冒烟通过。请检查摘要是否保留公开接口约束，且没有把未修复的问题标为完成。");

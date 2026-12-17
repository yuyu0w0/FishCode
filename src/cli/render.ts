import { stripVTControlCharacters } from "node:util";
import type { Transcript } from "../interaction/transcript.ts";
import type { AgentEvent } from "../shared/events.ts";
import type { TokenUsage } from "../shared/messages.ts";
import type { RunResult } from "../shared/runs.ts";
import type { SessionRecovery } from "../shared/sessions.ts";

const tokenFormat = new Intl.NumberFormat("en-US");
const percentFormat = new Intl.NumberFormat("en-US", { style: "percent", maximumFractionDigits: 1 });

export function formatRunUsage(result: Pick<RunResult, "usage" | "usageIncomplete">) {
	const { inputTokens, outputTokens } = result.usage;
	if (inputTokens === null && outputTokens === null) return "本次用量未知";
	const show = (tokens: number | null) => (tokens === null ? "未知" : tokenFormat.format(tokens));
	const partial = result.usageIncomplete || inputTokens === null || outputTokens === null;
	return `本次输入 ${show(inputTokens)} · 输出 ${show(outputTokens)} token${partial ? "（不完整）" : ""}`;
}

export function formatBudget(estimated: number, budget: number) {
	const percent = percentFormat.format(estimated / budget);
	return `输入预算预计已用 ${percent}${estimated > budget ? "（超预算）" : ""}`;
}

export function formatTasks(tasks: Transcript["tasks"]) {
	return tasks.flatMap(({ prompt, reason, steers }, index) => [
		`任务中断（${reason}）${index === 0 ? "，输入 /continue 续接" : ""}：${prompt}`,
		...steers.map((steer) => `待续接补充：${steer.content}`),
	]);
}

export function terminalText(text: string): string {
	return stripVTControlCharacters(text).replace(/\p{Cc}/gu, (character) =>
		character === "\n" || character === "\t" ? character : "",
	);
}

export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** 每条独立文本流只暂存可能跨分片的密钥前缀，其余正文立即显示。 */
export class SafeStream {
	private readonly secret: string;
	private pending = "";

	constructor(secret: string) {
		this.secret = secret;
	}

	push(text: string) {
		const safe = (this.pending + terminalText(text)).replaceAll(this.secret, "[已隐藏]");
		let end = Math.max(0, safe.length - this.secret.length + 1);
		while (end < safe.length && !this.secret.startsWith(safe.slice(end))) end++;
		this.pending = safe.slice(end);
		return safe.slice(0, end);
	}

	flush() {
		const rest = this.pending;
		this.pending = "";
		return rest;
	}
}

export class CliRenderer {
	private readonly write: (text: string) => void;
	private readonly stream: SafeStream;
	private streaming = false;
	private lastResult: string | null = null;

	constructor(write: (text: string) => void, secret: string) {
		this.write = write;
		this.stream = new SafeStream(secret);
	}

	private writeContent(text: string) {
		if (!text) return;
		this.write(text);
		this.streaming = true;
	}

	line(text: string) {
		this.write(`${this.streaming ? "\n" : ""}${terminalText(text)}\n`);
		this.streaming = false;
	}

	recovery(report: SessionRecovery) {
		for (const hint of report.hints) this.line(hint);
		if (report.backupPath) this.line(`会话日志备份 ${report.backupPath}`);
		if (report.interruptedRunIds.length) this.line(`中断的任务 ${report.interruptedRunIds.join("、")}`);
		if (report.unappliedSteers.length) this.line(`待续接的补充 ${report.unappliedSteers.length} 条`);
	}

	transcript(messages: Transcript["recent"]) {
		for (const message of messages) {
			if (message.role === "user") this.line(`你：${message.content}`);
			else if (message.role === "assistant" && message.content?.trim()) this.line(`FishCode：${message.content}`);
		}
	}

	contextUsage(usage: TokenUsage) {
		const { inputTokens, outputTokens, totalTokens, cacheHitTokens, cacheMissTokens } = usage;
		const show = (tokens: number | null) => (tokens === null ? "—" : tokenFormat.format(tokens));
		this.line("最近一次有用量的主请求 · API 实测");
		if (cacheHitTokens !== null || cacheMissTokens !== null)
			this.line(`输入缓存命中 ${show(cacheHitTokens)} token · 未命中 ${show(cacheMissTokens)} token`);
		this.line(`输入 ${show(inputTokens)} token · 输出 ${show(outputTokens)} token · 合计 ${show(totalTokens)} token`);
	}

	contextEstimate(estimatedInputTokens: number, inputBudgetTokens: number) {
		this.line("当前上下文 · 本地估算");
		this.line(
			`预计输入 ${tokenFormat.format(estimatedInputTokens)} token · 可用输入预算 ${tokenFormat.format(inputBudgetTokens)} token`,
		);
	}

	contextRemaining(estimatedInputTokens: number, inputBudgetTokens: number) {
		const remaining = Math.max(0, inputBudgetTokens - estimatedInputTokens);
		const remainingPercent = percentFormat.format(remaining / inputBudgetTokens);
		const status = estimatedInputTokens > inputBudgetTokens ? "（超预算）" : "";
		this.line(
			`预计剩余上下文 ${tokenFormat.format(remaining)} / ${tokenFormat.format(inputBudgetTokens)} token（${remainingPercent}）${status}`,
		);
	}

	finish(result: RunResult) {
		if (this.lastResult === result.runId) return;
		this.lastResult = result.runId;
		this.line(`任务结束 ${result.stopReason}${result.error ? `，${result.error.message}` : ""}`);
		if (result.unappliedSteers.length) this.line(`本轮保留 ${result.unappliedSteers.length} 条未应用补充`);
	}

	async publish(event: AgentEvent): Promise<void> {
		switch (event.type) {
			case "model_delta":
				if (event.payload.channel === "content" && event.payload.purpose !== "summary")
					this.writeContent(this.stream.push(event.payload.text));
				break;
			case "turn_end":
				this.writeContent(this.stream.flush());
				break;
			case "tool_start":
				this.line(`工具开始 ${event.payload.toolName} (${event.payload.toolCallId})`);
				break;
			case "tool_end": {
				const { toolName, toolCallId, status, sideEffectStatus } = event.payload.result;
				this.line(`工具结束 ${toolName} (${toolCallId}) ${status}，副作用 ${sideEffectStatus}`);
				break;
			}
			case "steer_queued":
				this.line(`补充待应用 ${event.payload.steer.steerId}`);
				break;
			case "steer_applied":
				this.line(`补充已应用 ${event.payload.steerId}`);
				break;
			case "compaction_start":
				this.line("正在压缩上下文");
				break;
			case "compaction_end":
				this.line(event.payload.error ? `上下文压缩失败，${event.payload.error.message}` : "上下文压缩完成");
				break;
			case "run_end":
				this.finish(event.payload.result);
				break;
		}
	}
}

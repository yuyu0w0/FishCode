import { lstat, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname } from "node:path";
import { unfinishedTasks } from "../session/recovery.ts";
import type { ToolStart } from "../shared/events.ts";
import type { Message, ToolCall, ToolMessage } from "../shared/messages.ts";
import type { SteerMessage } from "../shared/runs.ts";
import type { SessionEntry, SessionRecovery } from "../shared/sessions.ts";
import type { ToolResult } from "../shared/tools.ts";
import { savedToolSummary } from "../tool-runtime/prepare-call.ts";

type HistoryMessage =
	| Exclude<Message, ToolMessage>
	| {
			readonly role: "tool";
			readonly start: ToolStart;
			readonly result: ToolResult | null;
			readonly content: string;
			readonly logUnavailable: boolean;
	  };

export interface Transcript {
	readonly tasks: readonly TaskNotice[];
	readonly recent: readonly HistoryMessage[];
	/** 从最新输入开始，方向键可直接按下标调回。 */
	readonly inputs: readonly string[];
}

export interface TaskNotice {
	readonly runId: string;
	readonly prompt: string;
	readonly reason: string;
	readonly steers: readonly SteerMessage[];
}

export function rememberInput(history: string[], text: string) {
	if (history[0] === text) return;
	history.unshift(text);
	if (history.length > 100) history.pop();
}

async function logAvailable(path: string) {
	// 旧日志路径来自会话文件，只检查本机临时目录中的普通文件，不加载内容。
	if (!/^fishcode-bash-[a-f0-9-]+\.log$/i.test(basename(path))) return false;
	try {
		return dirname(path) === (await realpath(tmpdir())) && (await lstat(path)).isFile();
	} catch {
		return false;
	}
}

/** 恢复流程已按调用顺序校验并补齐结果。调用标识只在同一批内唯一。 */
export async function buildTranscript(
	entries: readonly SessionEntry[],
	recovery: SessionRecovery,
): Promise<Transcript> {
	const committed = entries.filter((entry) => entry.type === "message_committed");
	let start = Math.max(0, committed.length - 50);
	while (start > 0 && committed[start]?.payload.message.role === "tool") start--;
	const continuations = new Set<string>();
	const inputs: string[] = [];
	const verificationMessages = new Set<Message>();
	const seenSteers = new Set<string>();
	function rememberSteer({ content, steerId }: SteerMessage) {
		if (seenSteers.has(steerId)) return;
		seenSteers.add(steerId);
		rememberInput(inputs, content);
	}
	// 按首次接收顺序恢复，续接时重复入队或稍后提交的同一补充不重复计入。
	for (const { type, payload, runId } of entries) {
		if (type === "run_start" && runId && payload.continuedFromRunId) continuations.add(runId);
		if (type === "steer_queued") rememberSteer(payload.steer);
		if (type === "run_end") {
			for (const steer of payload.result.unappliedSteers) rememberSteer(steer);
		}
		if (type !== "message_committed" || payload.message.role !== "user") continue;
		if (payload.message.messageId.startsWith("steer:")) continue;
		if (runId && continuations.has(runId)) verificationMessages.add(payload.message);
		else rememberInput(inputs, payload.message.content);
	}
	const recent: HistoryMessage[] = [];
	let calls: readonly ToolCall[] = [];
	let index = 0;
	for (const { payload } of committed.slice(start)) {
		const { message, execution } = payload;
		if (verificationMessages.has(message)) continue;
		if (message.role === "assistant") {
			calls = message.toolCalls;
			index = 0;
		}
		if (message.role !== "tool") {
			recent.push(message);
			continue;
		}
		const call = calls[index++];
		if (!call || call.toolCallId !== message.toolCallId) throw new Error("历史工具结果未配对");
		const { toolCallId, content, createdAt } = message;
		const log = execution?.details?.logPath;
		recent.push({
			role: "tool",
			start: savedToolSummary(call) ?? { toolCallId, toolName: call.toolName },
			result: execution ? { ...execution, toolCallId, content, finishedAt: createdAt } : null,
			content,
			logUnavailable: call.toolName === "bash" && typeof log === "string" && !(await logAvailable(log)),
		});
	}
	const tasks = unfinishedTasks(entries, recovery).map(({ runId, prompt, result, steers, checks }) => ({
		runId,
		prompt,
		steers,
		reason: [
			result?.stopReason ?? "缺少结束记录",
			result?.error?.message,
			checks.length ? `${checks.length} 项操作待核查` : "",
		]
			.filter(Boolean)
			.join("，"),
	}));
	return { recent, inputs, tasks };
}

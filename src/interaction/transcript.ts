import { lstat, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname } from "node:path";
import type { ToolStart } from "../shared/events.ts";
import type { Message, ToolCall, ToolMessage } from "../shared/messages.ts";
import type { SessionEntry } from "../shared/sessions.ts";
import type { ToolResult } from "../shared/tools.ts";
import { startSummary } from "../tool-runtime/prepare-call.ts";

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
	readonly recent: readonly HistoryMessage[];
	readonly inputs: readonly string[];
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
export async function buildTranscript(entries: readonly SessionEntry[]): Promise<Transcript> {
	const committed = entries.filter((entry) => entry.type === "message_committed");
	let start = Math.max(0, committed.length - 50);
	while (start > 0 && committed[start]?.payload.message.role === "tool") start--;
	const continuations = new Set<string>();
	const inputs: string[] = [];
	const seen = new Set<string>();
	function remember(text: string, steerId?: string) {
		if (steerId) {
			if (seen.has(steerId)) return;
			seen.add(steerId);
		}
		if (inputs.at(-1) !== text) inputs.push(text);
	}
	// 按首次接收顺序恢复，续接时重复入队或稍后提交的同一补充不重复计入。
	for (const { type, payload, runId } of entries) {
		if (type === "run_start" && runId && payload.continuedFromRunId) continuations.add(runId);
		if (type === "steer_queued") remember(payload.steer.content, payload.steer.steerId);
		if (type === "run_end") {
			for (const steer of payload.result.unappliedSteers) remember(steer.content, steer.steerId);
		}
		if (
			type === "message_committed" &&
			payload.message.role === "user" &&
			!payload.message.messageId.startsWith("steer:") &&
			!(runId && continuations.has(runId))
		)
			remember(payload.message.content);
	}
	const recent: HistoryMessage[] = [];
	let calls: readonly ToolCall[] = [];
	let index = 0;
	for (const { runId, payload } of committed.slice(start)) {
		const { message, execution } = payload;
		if (message.role === "user" && runId && continuations.has(runId) && !message.messageId.startsWith("steer:"))
			continue;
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
		let args: unknown;
		try {
			args = JSON.parse(call.argumentsJson);
		} catch {
			// 无效参数本身也可能有已保存的失败结果。
		}
		const { toolCallId, content, createdAt } = message;
		const log = execution?.details?.logPath;
		recent.push({
			role: "tool",
			start: startSummary({ ...call, arguments: args }),
			result: execution ? { ...execution, toolCallId, content, finishedAt: createdAt } : null,
			content,
			logUnavailable: call.toolName === "bash" && typeof log === "string" && !(await logAvailable(log)),
		});
	}
	return { recent, inputs: inputs.slice(-100) };
}

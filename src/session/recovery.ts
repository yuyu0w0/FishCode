import { randomUUID } from "node:crypto";
import type { ToolCall } from "../shared/messages.ts";
import type { RunResult, SteerMessage } from "../shared/runs.ts";
import type { SessionEntry, SessionRecovery } from "../shared/sessions.ts";
import type { ToolResult } from "../shared/tools.ts";

export function recoverRuns(
	entries: readonly SessionEntry[],
): Pick<SessionRecovery, "interruptedRunIds" | "unappliedSteers"> {
	const started = new Set<string>();
	const interrupted = new Set<string>();
	const steers = new Map<string, SteerMessage & { runId: string }>();
	const applied = new Map<string, string>();
	function remember(steer: SteerMessage, runId: string, closing: boolean) {
		const prior = steers.get(steer.steerId);
		if (prior && (prior.content !== steer.content || prior.receivedAt !== steer.receivedAt))
			throw new Error(`steer 内容冲突：${steer.steerId}`);
		// 收尾列表保存原接收顺序，也可能是某条补充唯一成功写下的记录。
		if (closing) steers.delete(steer.steerId);
		steers.set(steer.steerId, prior ?? { ...steer, runId });
	}
	for (const entry of entries) {
		const { runId } = entry;
		switch (entry.type) {
			case "run_start":
				if (!runId || started.has(runId)) throw new Error(`Run 开始记录缺少 ID 或重复：${runId}`);
				if (entry.payload.continuedFromRunId && !started.has(entry.payload.continuedFromRunId)) {
					throw new Error(`Run 的续接来源不存在：${entry.payload.continuedFromRunId}`);
				}
				started.add(runId);
				interrupted.add(runId);
				break;
			case "run_end": {
				const { result } = entry.payload;
				if (!runId || result.runId !== runId || result.sessionId !== entry.sessionId || !interrupted.delete(runId)) {
					throw new Error(`Run 结束记录未配对：${runId}`);
				}
				for (const steer of result.unappliedSteers) remember(steer, runId, true);
				break;
			}
			case "steer_queued":
				if (!runId || !interrupted.has(runId)) throw new Error(`steer 缺少关联的活动 Run：${runId}`);
				remember(entry.payload.steer, runId, false);
				break;
			case "message_committed": {
				const { message } = entry.payload;
				if (message.role === "user" && message.messageId.startsWith("steer:")) {
					const id = message.messageId.slice("steer:".length);
					const queued = steers.get(id);
					if (
						!runId ||
						!interrupted.has(runId) ||
						!queued ||
						queued.content !== message.content ||
						queued.receivedAt !== message.createdAt ||
						applied.has(id)
					)
						throw new Error(`steer 用户消息关联异常：${id}`);
					applied.set(id, runId);
				}
				break;
			}
			case "steer_applied": {
				const { steerId, messageId } = entry.payload;
				if (!runId || !interrupted.has(runId) || messageId !== `steer:${steerId}` || applied.get(steerId) !== runId)
					throw new Error(`steer 应用记录缺少对应的用户消息：${steerId}`);
				break;
			}
		}
	}
	return {
		interruptedRunIds: [...interrupted],
		unappliedSteers: [...steers.values()].filter((steer) => !applied.has(steer.steerId)),
	};
}

export interface ContinuationCheck extends ToolCall {
	readonly pathReferences: boolean;
}

function needsVerification(execution: Pick<ToolResult, "status" | "sideEffectStatus"> | undefined) {
	return !execution || execution.status === "unknown" || execution.sideEffectStatus === "unknown";
}

interface Task {
	runId: string;
	runIds: string[];
	prompt?: string;
	result: RunResult | undefined;
	steers: SteerMessage[];
	checks: ContinuationCheck[];
}

/** 续接沿用原任务。按每个任务最近一次运行的顺序展示，首项即 /continue 的目标。 */
export function unfinishedTasks(entries: readonly SessionEntry[], recovery: SessionRecovery) {
	const byRun = new Map<string, Task>();
	const latest = new Set<Task>();
	const references = new Set<string>();
	let calls: readonly ToolCall[] = [];
	for (const entry of entries) {
		const { runId } = entry;
		if (!runId) continue;
		if (entry.type === "run_start") {
			const source = entry.payload.continuedFromRunId;
			const task: Task = (source && byRun.get(source)) || {
				runId,
				runIds: [],
				result: undefined,
				steers: [],
				checks: [],
			};
			task.runId = runId;
			task.runIds.push(runId);
			task.result = undefined;
			byRun.set(runId, task);
			latest.delete(task);
			latest.add(task);
			if (entry.payload.pathReferences === true) references.add(runId);
			continue;
		}
		const task = byRun.get(runId);
		if (!task) continue;
		if (entry.type === "run_end") task.result = entry.payload.result;
		if (entry.type !== "message_committed") continue;
		const { message, execution } = entry.payload;
		if (message.role === "user" && task.runIds[0] === runId && !message.messageId.startsWith("steer:")) {
			task.prompt ??= message.content;
		}
		if (message.role === "assistant") calls = message.toolCalls;
		if (message.role === "tool" && needsVerification(execution)) {
			const call = calls.find((call) => call.toolCallId === message.toolCallId);
			if (call) task.checks.push({ ...call, pathReferences: references.has(runId) });
		}
	}
	for (const steer of recovery.unappliedSteers) byRun.get(steer.runId)?.steers.push(steer);
	return [...latest]
		.reverse()
		.filter(
			(task): task is Task & { prompt: string } =>
				task.prompt !== undefined && (task.result?.stopReason !== "model_stop" || task.steers.length > 0),
		);
}

export function findContinuation(entries: readonly SessionEntry[], recovery: SessionRecovery) {
	return unfinishedTasks(entries, recovery)[0] ?? null;
}

/** M6-J 始终按调用顺序追加结果；崩溃只可能截掉末批的一段后缀。 */
export function recoverToolCalls(entries: readonly SessionEntry[]) {
	let calls: readonly ToolCall[] = [];
	let received = 0;
	let owner: SessionEntry | undefined;
	let hasFileChange = false;
	let hasUnknown = false;
	for (const entry of entries) {
		if (entry.type !== "message_committed") continue;
		const { message, execution } = entry.payload;
		if (message.role === "tool") {
			const call = calls[received];
			if (
				!call ||
				call.toolCallId !== message.toolCallId ||
				owner?.runId !== entry.runId ||
				(execution && execution.toolName !== call.toolName)
			) {
				throw new Error(`工具结果关联异常：${message.toolCallId}`);
			}
			received++;
			if (needsVerification(execution)) {
				hasUnknown = true;
				hasFileChange ||= call.toolName === "edit" || call.toolName === "write";
			}
			continue;
		}
		if (received !== calls.length) throw new Error("历史中间存在未配对的工具调用");
		calls = message.role === "assistant" ? message.toolCalls : [];
		if (new Set(calls.map((call) => call.toolCallId)).size !== calls.length) throw new Error("工具调用 ID 重复");
		received = 0;
		owner = entry;
		hasUnknown = false;
		hasFileChange = false;
	}
	const missing: SessionEntry[] = [];
	const timestamp = new Date().toISOString();
	const warning = "执行结果未知，需核查副作用";
	const readFirst = "先读取当前文件确认状态";
	if (owner) {
		for (const { toolCallId, toolName } of calls.slice(received)) {
			const changesFile = toolName === "edit" || toolName === "write";
			hasFileChange ||= changesFile;
			hasUnknown = true;
			const content = changesFile ? `${readFirst}。${warning}。` : warning;
			missing.push({
				type: "message_committed",
				schemaVersion: 1,
				sessionId: owner.sessionId,
				runId: owner.runId,
				entryId: randomUUID(),
				timestamp,
				payload: {
					message: { role: "tool", messageId: randomUUID(), createdAt: timestamp, toolCallId, content },
					execution: {
						toolName,
						status: "unknown",
						sideEffectStatus: "unknown",
						startedAt: null,
						error: { code: "tool_error", message: warning, retryable: false, details: null },
						details: { recovered: true },
					},
				},
			});
		}
	}
	const hints: string[] = [];
	if (hasFileChange) hints.push(readFirst);
	if (hasUnknown) hints.push(warning);
	return { missing, hints };
}

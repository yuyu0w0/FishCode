import {
	CONTEXT_DEFAULTS,
	defaultMaxOutputTokens,
	MAX_OUTPUT_TOKENS_LIMIT,
	MODEL_DEFAULTS,
} from "../config/defaults.ts";
import type { ModelRequest, ModelResponse } from "../model/types.ts";
import {
	type ContextManager,
	ContextPreparationError,
	type ContextRequest,
	type ContextResult,
	type HistorySnapshot,
} from "../shared/context.ts";
import type { Message } from "../shared/messages.ts";
import {
	findCoveredIndex,
	findPendingUserMessages,
	groupMessageBlocks,
	type MessageBlock,
	selectRecentStart,
} from "./message-blocks.ts";
import { estimateMessageTokens, TokenEstimator } from "./token-estimator.ts";

export interface ContextManagerOptions {
	readonly contextWindow: number;
	readonly contextSafetyMarginTokens?: number;
	readonly keepRecentTokens?: number;
}

function inputBudget(options: ContextManagerOptions, request: ContextRequest): number {
	const { contextWindow, contextSafetyMarginTokens = CONTEXT_DEFAULTS.contextSafetyMarginTokens } = options;
	const maxOutputTokens =
		request.maxOutputTokens ??
		defaultMaxOutputTokens(
			request.thinking ?? MODEL_DEFAULTS.thinking,
			request.reasoningEffort ?? MODEL_DEFAULTS.reasoningEffort,
		);
	for (const [field, value, minimum] of [
		["contextWindow", contextWindow, 1],
		["contextSafetyMarginTokens", contextSafetyMarginTokens, 0],
		["keepRecentTokens", options.keepRecentTokens ?? CONTEXT_DEFAULTS.keepRecentTokens, 0],
		["maxOutputTokens", maxOutputTokens, 1],
	] as const) {
		if (!Number.isSafeInteger(value) || value < minimum) {
			throw new ContextPreparationError("config_error", `${field} 必须是大于等于 ${minimum} 的安全整数`, { field });
		}
	}
	if (maxOutputTokens > MAX_OUTPUT_TOKENS_LIMIT) {
		throw new ContextPreparationError("config_error", "maxOutputTokens 超过模型的输出上限", {
			field: "maxOutputTokens",
		});
	}
	const budget = contextWindow - maxOutputTokens - contextSafetyMarginTokens;
	if (budget <= 0) {
		throw new ContextPreparationError("config_error", "为输出和安全余量预留后，输入预算必须大于零", {
			field: "inputBudgetTokens",
			contextWindow,
			maxOutputTokens,
			contextSafetyMarginTokens,
		});
	}
	return budget;
}

export class DefaultContextManager implements ContextManager {
	private readonly options: ContextManagerOptions;
	private readonly estimators = new Map<string, TokenEstimator>();

	constructor(options: ContextManagerOptions) {
		this.options = options;
	}

	async prepare(snapshot: HistorySnapshot, request: ContextRequest, signal: AbortSignal): Promise<ContextResult> {
		const estimator = this.estimators.get(snapshot.sessionId) ?? new TokenEstimator();
		return this.prepareWithEstimator(snapshot, request, signal, estimator);
	}

	async preview(snapshot: HistorySnapshot, request: ContextRequest, signal: AbortSignal): Promise<ContextResult> {
		return this.prepareWithEstimator(snapshot, request, signal, new TokenEstimator());
	}

	/** 为手动查看计算预算，即使超限也返回数字。 */
	inspect(
		snapshot: HistorySnapshot,
		request: ContextRequest,
		signal: AbortSignal,
	): Pick<ContextResult, "estimatedInputTokens" | "inputBudgetTokens"> {
		const { estimatedInputTokens, inputBudgetTokens } = this.prepareWithEstimator(
			snapshot,
			request,
			signal,
			new TokenEstimator(),
			true,
		);
		return { estimatedInputTokens, inputBudgetTokens };
	}

	observe(sessionId: string, checkpointId: string | null, request: ModelRequest, response: ModelResponse): void {
		const estimator = this.estimators.get(sessionId) ?? new TokenEstimator();
		estimator.observe({ ...request, sessionId, checkpointId }, response);
		this.estimators.set(sessionId, estimator);
	}

	invalidate(sessionId: string): void {
		this.estimators.delete(sessionId);
	}

	private prepareWithEstimator(
		snapshot: HistorySnapshot,
		request: ContextRequest,
		signal: AbortSignal,
		estimator: TokenEstimator,
		allowOverflow = false,
	): ContextResult {
		signal.throwIfAborted();
		const inputBudgetTokens = inputBudget(this.options, request);
		const { checkpoint, historyVersion, sessionId } = snapshot;
		const system = snapshot.messages[0];
		if (system?.role !== "system") {
			throw new ContextPreparationError("context_error", "上下文首条消息必须是当前系统提示词");
		}
		const history = snapshot.messages.slice(1);
		let blocks: readonly MessageBlock[];
		try {
			blocks = groupMessageBlocks(history);
		} catch (cause) {
			if (!(cause instanceof Error)) throw cause;
			throw new ContextPreparationError("context_error", cause.message);
		}
		const pendingUsers = new Set<Message>(findPendingUserMessages(history));
		const prefix: Message[] = [system];
		let retainedStart = 0;
		if (checkpoint) {
			const coveredIndex = findCoveredIndex(history, blocks, checkpoint.coveredThroughMessageId);
			if (
				coveredIndex < 0 ||
				!Number.isSafeInteger(checkpoint.historyVersion) ||
				checkpoint.historyVersion < 0 ||
				checkpoint.historyVersion > historyVersion ||
				!checkpoint.summary.trim()
			) {
				throw new ContextPreparationError("context_error", "摘要检查点或历史覆盖边界无效", {
					checkpointId: checkpoint.checkpointId,
					coveredThroughMessageId: checkpoint.coveredThroughMessageId,
				});
			}
			retainedStart = coveredIndex + 1;
			prefix.push({
				role: "user",
				messageId: `summary:${checkpoint.checkpointId}`,
				createdAt: checkpoint.createdAt,
				content: `以下是已归档的会话摘要，供理解后续消息使用。\n\n${checkpoint.summary}`,
			});
		}
		// 覆盖点越过尚未响应的用户消息时，仍在未覆盖历史之前发送它们的原文。
		const coveredPendingUsers = history.slice(0, retainedStart).filter((message) => pendingUsers.has(message));
		const messages = [...prefix, ...coveredPendingUsers, ...history.slice(retainedStart)];
		const input = { ...request, sessionId, checkpointId: checkpoint?.checkpointId ?? null, messages };
		const estimatedInputTokens = estimator.estimate(input).tokens;
		if (!allowOverflow && estimatedInputTokens > inputBudgetTokens) {
			// 候选范围是诊断信息，只有新摘要提交后才可省略对应原文。
			const fixedTokens = new TokenEstimator().estimate({ ...input, messages: prefix }).tokens;
			let pendingTokens = 0;
			for (const message of pendingUsers) pendingTokens += estimateMessageTokens(message);
			const requiredInputTokens = fixedTokens + pendingTokens;
			let suggestedCoveredThroughMessageId: string | null = null;
			if (requiredInputTokens <= inputBudgetTokens) {
				const keepRecentTokens = this.options.keepRecentTokens ?? CONTEXT_DEFAULTS.keepRecentTokens;
				const tailBudget = Math.max(
					0,
					Math.min(keepRecentTokens - pendingTokens, inputBudgetTokens - requiredInputTokens),
				);
				const recentStart = selectRecentStart(
					history,
					blocks.filter(({ start }) => start >= retainedStart),
					pendingUsers,
					tailBudget,
				);
				if (recentStart > retainedStart) suggestedCoveredThroughMessageId = history[recentStart - 1]?.messageId ?? null;
			}
			throw new ContextPreparationError("context_error", "上下文估算超过本次请求的输入预算", {
				estimatedInputTokens,
				inputBudgetTokens,
				requiredInputTokens,
				suggestedCoveredThroughMessageId,
			});
		}
		const coveredPendingTokens = coveredPendingUsers.reduce((sum, message) => sum + estimateMessageTokens(message), 0);
		return {
			historyVersion,
			messages,
			checkpoint,
			estimatedInputTokens,
			inputBudgetTokens,
			...(coveredPendingTokens ? { coveredPendingTokens } : {}),
		};
	}
}

import { randomUUID } from "node:crypto";
import { CONTEXT_DEFAULTS, type DeepSeekModel, MAX_OUTPUT_TOKENS_LIMIT } from "../config/defaults.ts";
import { type ModelClient, ModelRequestError, type ModelResponse } from "../model/types.ts";
import { ContextPreparationError, type HistorySnapshot } from "../shared/context.ts";
import type { TokenUsage } from "../shared/messages.ts";
import { findCoveredIndex, groupMessageBlocks, type MessageBlock } from "./message-blocks.ts";
import { buildSummaryPrompt, SUMMARY_SECTIONS } from "./summary-prompt.ts";
import { TokenEstimator } from "./token-estimator.ts";

export interface CompactorOptions {
	readonly contextWindow: number;
	readonly contextSafetyMarginTokens?: number;
	readonly summaryMaxOutputTokens?: number;
}

export interface CompactionInput {
	readonly snapshot: HistorySnapshot;
	readonly coveredThroughMessageId: string;
	readonly model: DeepSeekModel;
	readonly focus?: string;
	readonly signal: AbortSignal;
	/** 通过输入预检、即将调用模型时执行。抛错可停止本次请求。 */
	readonly beforeModelAttempt?: () => void;
}

export interface CompactionDraft {
	readonly historyVersion: number;
	readonly coveredThroughMessageId: string;
	readonly summary: string;
	readonly summaryCalls: 1;
	readonly estimatedInputTokens: number;
	readonly inputBudgetTokens: number;
	readonly usage: TokenUsage;
	readonly usageIncomplete: boolean;
}

function getSummaryBudget(options: CompactorOptions) {
	const {
		contextWindow,
		contextSafetyMarginTokens = CONTEXT_DEFAULTS.contextSafetyMarginTokens,
		summaryMaxOutputTokens = CONTEXT_DEFAULTS.summaryMaxOutputTokens,
	} = options;
	for (const [field, value, minimum] of [
		["contextWindow", contextWindow, 1],
		["contextSafetyMarginTokens", contextSafetyMarginTokens, 0],
		["summaryMaxOutputTokens", summaryMaxOutputTokens, 1],
	] as const) {
		if (!Number.isSafeInteger(value) || value < minimum) {
			throw new ContextPreparationError("config_error", `${field} 必须是大于等于 ${minimum} 的安全整数`, { field });
		}
	}
	if (summaryMaxOutputTokens > MAX_OUTPUT_TOKENS_LIMIT) {
		throw new ContextPreparationError("config_error", "摘要输出上限超过模型允许值", {
			field: "summaryMaxOutputTokens",
		});
	}
	const inputBudgetTokens = contextWindow - summaryMaxOutputTokens - contextSafetyMarginTokens;
	if (inputBudgetTokens <= 0) {
		throw new ContextPreparationError("config_error", "摘要请求的输入预算必须大于零", {
			contextWindow,
			summaryMaxOutputTokens,
			contextSafetyMarginTokens,
			inputBudgetTokens,
		});
	}
	return { inputBudgetTokens, summaryMaxOutputTokens };
}

/** 按顺序检查所有固定标题和正文，代码块中的标题属于正文。 */
function hasCompleteSummary(summary: string): boolean {
	let section = -1;
	let hasBody = false;
	let fence: string | undefined;
	for (const line of summary.split(/\r?\n/u)) {
		const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
		const delimiter = fenceMatch?.[1];
		if (fence) {
			if (delimiter?.startsWith(fence) && !fenceMatch?.[2]?.trim()) fence = undefined;
			else if (line.trim()) hasBody = true;
			continue;
		}
		if (!line.trim()) continue;
		const heading = /^ {0,3}##[ \t]+(.+)$/u.exec(line);
		if (heading) {
			if ((section >= 0 && !hasBody) || heading[1]?.trim() !== SUMMARY_SECTIONS[section + 1]?.[0]) return false;
			section++;
			hasBody = false;
		} else {
			if (section < 0) return false;
			if (delimiter) fence = delimiter;
			else hasBody = true;
		}
	}
	return section === SUMMARY_SECTIONS.length - 1 && hasBody && fence === undefined;
}

function summaryFailure(
	response: ModelResponse,
	code: "cancelled" | "output_truncated" | "protocol_error",
	message: string,
): ModelRequestError {
	// 保留已发生用量和部分正文供诊断，清除模型返回的工具调用。
	return new ModelRequestError(
		{ code, message, retryable: false, details: { finishReason: response.finishReason } },
		{ ...response, message: { ...response.message, toolCalls: [] } },
	);
}

/** 每次压缩只生成一次摘要，调用方负责复算主请求预算和提交检查点。 */
export class Compactor {
	private readonly client: ModelClient;
	private readonly options: CompactorOptions;

	constructor(client: ModelClient, options: CompactorOptions) {
		this.client = client;
		this.options = options;
	}

	async summarize(input: CompactionInput): Promise<CompactionDraft> {
		const { snapshot, coveredThroughMessageId, model, focus, signal } = input;
		signal.throwIfAborted();
		const { inputBudgetTokens, summaryMaxOutputTokens } = getSummaryBudget(this.options);
		const { messages, checkpoint, historyVersion, sessionId } = snapshot;
		const history = messages[0]?.role === "system" ? messages.slice(1) : messages;
		let blocks: readonly MessageBlock[];
		try {
			blocks = groupMessageBlocks(history);
		} catch (cause) {
			if (!(cause instanceof Error)) throw cause;
			throw new ContextPreparationError("context_error", cause.message);
		}
		let start = 0;
		if (checkpoint) {
			const previousIndex = findCoveredIndex(history, blocks, checkpoint.coveredThroughMessageId);
			if (
				previousIndex < 0 ||
				!Number.isSafeInteger(checkpoint.historyVersion) ||
				checkpoint.historyVersion < 0 ||
				checkpoint.historyVersion > historyVersion ||
				!checkpoint.summary.trim()
			) {
				throw new ContextPreparationError("context_error", "旧摘要检查点或覆盖边界无效", {
					checkpointId: checkpoint.checkpointId,
				});
			}
			start = previousIndex + 1;
		}
		const coveredIndex = findCoveredIndex(history, blocks, coveredThroughMessageId);
		const last = history[coveredIndex];
		if (!last || coveredIndex < start) {
			throw new ContextPreparationError("context_error", "压缩覆盖点必须推进到未覆盖历史中的完整块末尾", {
				coveredThroughMessageId,
			});
		}

		const summaryMessages = buildSummaryPrompt({
			messages: history.slice(start, coveredIndex + 1),
			previousSummary: checkpoint?.summary ?? null,
			createdAt: last.createdAt,
			...(focus === undefined ? {} : { focus }),
		});
		const request = {
			requestId: randomUUID(),
			model,
			messages: summaryMessages,
			purpose: "summary",
			thinking: "disabled",
			tools: [],
			maxOutputTokens: summaryMaxOutputTokens,
		} as const;
		const estimatedInputTokens = new TokenEstimator().estimate({
			...request,
			sessionId,
			checkpointId: checkpoint?.checkpointId ?? null,
		}).tokens;
		if (estimatedInputTokens > inputBudgetTokens) {
			throw new ContextPreparationError("context_error", "完整摘要材料超过单次摘要请求的输入预算", {
				coveredThroughMessageId,
				estimatedInputTokens,
				inputBudgetTokens,
			});
		}
		input.beforeModelAttempt?.();
		const response = await this.client.generate(request, { signal });
		if (signal.aborted) throw summaryFailure(response, "cancelled", "摘要生成已取消");
		if (response.finishReason === "length") throw summaryFailure(response, "output_truncated", "摘要到达输出上限");
		if (response.finishReason !== "stop" || response.message.toolCalls.length > 0) {
			throw summaryFailure(response, "protocol_error", "摘要必须正常结束且只能包含文本");
		}
		const summary = response.message.content?.trim() ?? "";
		if (!hasCompleteSummary(summary)) throw summaryFailure(response, "protocol_error", "摘要缺少固定标题或段落正文");

		return {
			historyVersion,
			coveredThroughMessageId,
			summary,
			summaryCalls: 1,
			estimatedInputTokens,
			inputBudgetTokens,
			usage: response.usage,
			usageIncomplete: response.usageIncomplete,
		};
	}
}

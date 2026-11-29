import type { Message, UserMessage } from "../shared/messages.ts";
import { estimateMessageTokens } from "./token-estimator.ts";

export interface MessageBlock {
	readonly start: number;
	/** 结束索引不包含在块内。 */
	readonly end: number;
}

/** 工具结果必须紧跟对应助手消息，并按调用顺序一一配对。 */
export function groupMessageBlocks(messages: readonly Message[]): readonly MessageBlock[] {
	const blocks: MessageBlock[] = [];
	let nextStart = 0;
	for (const [start, message] of messages.entries()) {
		if (start < nextStart) continue;
		if (message.role === "tool") throw new Error("历史中有未关联的工具结果");

		let end = start + 1;
		if (message.role === "assistant" && message.toolCalls.length > 0) {
			const seen = new Set<string>();
			for (const call of message.toolCalls) {
				const result = messages[end++];
				if (
					!call.toolCallId ||
					seen.has(call.toolCallId) ||
					result?.role !== "tool" ||
					result.toolCallId !== call.toolCallId
				) {
					throw new Error("历史中有未配对的工具调用，需要先核查并恢复会话");
				}
				seen.add(call.toolCallId);
			}
		}
		blocks.push({ start, end });
		nextStart = end;
	}
	return blocks;
}

/** 摘要覆盖点必须唯一，并且对应一个完整块的末尾。 */
export function findCoveredIndex(messages: readonly Message[], blocks: readonly MessageBlock[], id: string): number {
	const matches = (message: Message) => message.messageId === id;
	const index = messages.findIndex(matches);
	if (
		index < 0 ||
		messages[index]?.role === "system" ||
		messages.findLastIndex(matches) !== index ||
		!blocks.some(({ end }) => end === index + 1)
	) {
		return -1;
	}
	return index;
}

/** 最后一次最终回答之后，只有用户输入与 steer 需要保留原文。 */
export function findPendingUserMessages(messages: readonly Message[]): readonly UserMessage[] {
	const pending: UserMessage[] = [];
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (message?.role === "assistant" && message.toolCalls.length === 0) break;
		if (message?.role === "user") pending.push(message);
	}
	return pending.reverse();
}

/** 从尾部选择连续的完整块。已单独计入预算的原文不重复扣费。 */
export function selectRecentStart(
	messages: readonly Message[],
	blocks: readonly MessageBlock[],
	pendingUsers: ReadonlySet<Message>,
	tokenBudget: number,
): number {
	let start = messages.length;
	let remaining = tokenBudget;
	for (const { start: blockStart, end } of blocks.toReversed()) {
		const tokens = messages
			.slice(blockStart, end)
			.reduce((sum, message) => (pendingUsers.has(message) ? sum : sum + estimateMessageTokens(message)), 0);
		if (tokens > remaining) break;
		remaining -= tokens;
		start = blockStart;
	}
	return start;
}

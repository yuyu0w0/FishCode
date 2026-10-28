export type ModelFinishReason =
	| "stop"
	| "tool_calls"
	| "length"
	| "content_filter"
	| "insufficient_system_resource"
	| "aborted";

export interface ToolCall {
	readonly toolCallId: string;
	/** Kept as a string so the tool pipeline can reject unknown tool names. */
	readonly toolName: string;
	readonly argumentsJson: string;
}

export interface TokenUsage {
	readonly inputTokens: number | null;
	readonly outputTokens: number | null;
	readonly totalTokens: number | null;
	/** These are subdivisions of inputTokens, not additional tokens. */
	readonly cacheHitTokens: number | null;
	readonly cacheMissTokens: number | null;
}

interface MessageBase {
	readonly messageId: string;
	/** ISO 8601 UTC timestamp. */
	readonly createdAt: string;
}

export interface SystemMessage extends MessageBase {
	readonly role: "system";
	readonly content: string;
}

export interface UserMessage extends MessageBase {
	readonly role: "user";
	readonly content: string;
}

export interface AssistantMessage extends MessageBase {
	readonly role: "assistant";
	readonly content: string | null;
	/** Preserved in history; the DeepSeek adapter maps this to reasoning_content. */
	readonly reasoningContent: string | null;
	readonly toolCalls: readonly ToolCall[];
}

export interface ToolMessage extends MessageBase {
	readonly role: "tool";
	readonly content: string;
	readonly toolCallId: string;
}

export type Message = SystemMessage | UserMessage | AssistantMessage | ToolMessage;

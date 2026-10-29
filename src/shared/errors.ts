export type JsonValue = string | number | boolean | null | JsonObject | readonly JsonValue[];

export interface JsonObject {
	readonly [key: string]: JsonValue;
}

export type ErrorCode =
	| "config_not_implemented"
	| "config_error"
	| "protocol_error"
	| "transport_error"
	/** finish_reason=length: the output budget ran out before the response completed. */
	| "output_truncated"
	/** finish_reason=content_filter. */
	| "content_filtered"
	/** finish_reason=insufficient_system_resource or HTTP 503. */
	| "provider_overloaded"
	| "tool_error"
	| "context_error"
	| "persistence_error"
	| "cancelled"
	| "timeout"
	| "internal_error";

export interface AppError {
	readonly code: ErrorCode;
	readonly message: string;
	readonly retryable: boolean;
	readonly details: JsonObject | null;
}

export type StopReason =
	| "model_stop"
	| "cancelled"
	| "max_turns"
	| "max_tool_calls"
	| "max_duration"
	| "model_error"
	| "protocol_error"
	| "output_truncated"
	| "tool_effect_unknown"
	| "context_error"
	| "persistence_error"
	| "internal_error";

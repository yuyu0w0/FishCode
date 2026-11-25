import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DeepSeekClient } from "../../src/model/deepseek-client.ts";
import { type ModelEvent, type ModelRequest, ModelRequestError } from "../../src/model/types.ts";

const request: ModelRequest = {
	requestId: "r1",
	messages: [{ messageId: "u1", role: "user", content: "你好", createdAt: "2026-10-29T00:00:00.000Z" }],
};
const usage = {
	prompt_tokens: 100,
	completion_tokens: 20,
	total_tokens: 120,
	prompt_cache_hit_tokens: 80,
	prompt_cache_miss_tokens: 20,
};

function chunk(delta: object = {}, finish_reason: string | null = null, extra: object = {}): object {
	return {
		id: "response-1",
		object: "chat.completion.chunk",
		created: 1793232000,
		model: "deepseek-flash",
		choices: [{ index: 0, delta, finish_reason, logprobs: null }],
		...extra,
	};
}

function response(chunks: readonly object[], splitBytes = false): Response {
	const encoded = new TextEncoder().encode(
		`${chunks.map((value) => `data: ${JSON.stringify(value)}\n\n`).join("")}data: [DONE]\n\n`,
	);
	let offset = 0;
	return new Response(
		new ReadableStream<Uint8Array>({
			pull(controller) {
				if (offset === encoded.length) {
					controller.close();
					return;
				}
				const next = splitBytes ? offset + 1 : encoded.length;
				controller.enqueue(encoded.slice(offset, next));
				offset = next;
			},
		}),
		{ headers: { "Content-Type": "text/event-stream" } },
	);
}

beforeEach(() => {
	vi.stubGlobal(
		"fetch",
		vi.fn(() => Promise.reject(new Error("Uninjected network requests are forbidden"))),
	);
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe("DeepSeek client streaming", () => {
	it("streams both channels through the real SDK and returns the same complete Chinese text", async () => {
		const events: ModelEvent[] = [];
		const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
			expect(String(input)).toBe("https://api.deepseek.com/chat/completions");
			expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fake-key");
			expect(JSON.parse(String(init?.body))).toMatchObject({
				stream: true,
				model: "deepseek-flash",
				thinking: { type: "enabled" },
				reasoning_effort: "high",
			});
			return response(
				[
					chunk({ reasoning_content: "先想", content: "你" }),
					chunk({ reasoning_content: "清楚", content: "好" }),
					chunk({}, "stop", { usage }),
				],
				true,
			);
		});
		const result = await new DeepSeekClient({ apiKey: "fake-key", fetch }).generate(request, {
			onEvent: (event) => {
				events.push(event);
			},
		});
		expect(result.message).toMatchObject({
			role: "assistant",
			content: "你好",
			reasoningContent: "先想清楚",
			toolCalls: [],
		});
		expect(result.finishReason).toBe("stop");
		expect(result.usage).toEqual({
			inputTokens: 100,
			outputTokens: 20,
			totalTokens: 120,
			cacheHitTokens: 80,
			cacheMissTokens: 20,
		});
		expect(result.usageIncomplete).toBe(false);
		expect(
			events
				.filter((event) => event.type === "model_delta")
				.map((event) => [event.payload.channel, event.payload.text]),
		).toEqual([
			["reasoningContent", "先想"],
			["content", "你"],
			["reasoningContent", "清楚"],
			["content", "好"],
		]);
		expect(events.at(-1)).toMatchObject({
			type: "model_end",
			payload: { requestId: "r1", purpose: "agent", finishReason: "stop", usage: result.usage },
		});
		expect(new Set(events.map((event) => event.payload.attemptId)).size).toBe(1);
		expect(fetch).toHaveBeenCalledTimes(1);
	});

	it("awaits each asynchronous observer before delivering the next delta", async () => {
		const seen: string[] = [];
		const client = new DeepSeekClient({
			apiKey: "fake",
			fetch: async () => response([chunk({ content: "a" }), chunk({ content: "b" }), chunk({}, "stop")]),
		});
		await client.generate(request, {
			onEvent: async (event) => {
				if (event.type === "model_delta") {
					await Promise.resolve();
					seen.push(event.payload.text);
				}
			},
		});
		expect(seen).toEqual(["a", "b"]);
	});

	it("accumulates interleaved tool calls by index and returns them in original index order", async () => {
		const result = await new DeepSeekClient({
			apiKey: "fake",
			fetch: async () =>
				response([
					chunk({
						tool_calls: [
							{ index: 1, id: "b", type: "function", function: { name: "read", arguments: '{"path":"b' } },
							{ index: 0, id: "a", type: "function", function: { name: "read", arguments: '{"path":' } },
						],
					}),
					chunk({
						tool_calls: [
							{ index: 0, function: { arguments: '"a.ts"}' } },
							{ index: 1, function: { arguments: '.ts"}' } },
						],
					}),
					chunk({}, "tool_calls", { usage }),
				]),
		}).generate(request);
		expect(result.message.toolCalls).toEqual([
			{ toolCallId: "a", toolName: "read", argumentsJson: '{"path":"a.ts"}' },
			{ toolCallId: "b", toolName: "read", argumentsJson: '{"path":"b.ts"}' },
		]);
		expect(result.message.content).toBeNull();
	});

	it("keeps usage unknown when absent and does not overwrite known counters with null", async () => {
		const client = new DeepSeekClient({
			apiKey: "fake",
			fetch: async () =>
				response([chunk({ content: "ok" }, null, { usage: { prompt_tokens: 5 } }), chunk({}, "stop", { usage: null })]),
		});
		const result = await client.generate(request);
		expect(result.usage).toEqual({
			inputTokens: 5,
			outputTokens: null,
			totalTokens: null,
			cacheHitTokens: null,
			cacheMissTokens: null,
		});
		expect(result.usageIncomplete).toBe(true);
	});

	it("accepts a final usage-only chunk without losing the previous finish reason", async () => {
		const result = await new DeepSeekClient({
			apiKey: "fake",
			fetch: async () => response([chunk({ content: "ok" }, "stop"), { choices: [], usage }]),
		}).generate(request);
		expect(result.usage.totalTokens).toBe(120);
		expect(result.finishReason).toBe("stop");
	});

	it.each([
		["length", "output_truncated", false],
		["content_filter", "content_filtered", false],
		["insufficient_system_resource", "provider_overloaded", true],
		["aborted", "transport_error", true],
	] as const)(
		"maps %s to %s (retryable=%s) with partial text but no executable calls",
		async (finish, code, retryable) => {
			const task = new DeepSeekClient({
				apiKey: "fake",
				fetch: async () =>
					response([
						chunk({
							content: "部分答案",
							reasoning_content: "思考",
							tool_calls: [{ index: 0, id: "a", function: { name: "read", arguments: "{}" } }],
						}),
						chunk({}, finish, { usage }),
					]),
			}).generate(request);
			await expect(task).rejects.toMatchObject({
				code,
				retryable,
				details: { finishReason: finish },
				partial: {
					finishReason: finish,
					message: { content: "部分答案", reasoningContent: "思考", toolCalls: [] },
					usage: { totalTokens: 120 },
				},
			});
		},
	);

	it.each([
		["empty choice", { choices: [] }],
		["unknown finish", chunk({}, "invented")],
		["missing name", chunk({ tool_calls: [{ index: 0, id: "a", function: { arguments: "{}" } }] }, "tool_calls")],
		["missing ID", chunk({ tool_calls: [{ index: 0, function: { name: "read", arguments: "{}" } }] }, "tool_calls")],
		[
			"non-contiguous index",
			chunk({ tool_calls: [{ index: 1, id: "a", function: { name: "read", arguments: "{}" } }] }, "tool_calls"),
		],
		["tool_calls without calls", chunk({ content: "none" }, "tool_calls")],
		[
			"duplicate IDs",
			chunk(
				{
					tool_calls: [
						{ index: 0, id: "a", function: { name: "read", arguments: "{}" } },
						{ index: 1, id: "a", function: { name: "read", arguments: "{}" } },
					],
				},
				"tool_calls",
			),
		],
		[
			"unsupported type",
			chunk(
				{ tool_calls: [{ index: 0, id: "a", type: "custom", function: { name: "read", arguments: "{}" } }] },
				"tool_calls",
			),
		],
		[
			"tool with stop",
			chunk({ tool_calls: [{ index: 0, id: "a", function: { name: "read", arguments: "{}" } }] }, "stop"),
		],
	] as const)("rejects %s and never exposes executable calls", async (_name, data) => {
		const events: ModelEvent[] = [];
		const task = new DeepSeekClient({ apiKey: "fake", fetch: async () => response([data]) }).generate(request, {
			onEvent: (event) => {
				events.push(event);
			},
		});
		await expect(task).rejects.toMatchObject({
			code: "protocol_error",
			retryable: false,
			partial: { message: { toolCalls: [] } },
		});
		expect(events.filter((event) => event.type === "model_end")).toHaveLength(1);
	});

	it("rejects content after the terminal chunk as a protocol error", async () => {
		await expect(
			new DeepSeekClient({
				apiKey: "fake",
				fetch: async () => response([chunk({}, "stop"), chunk({ content: "late" })]),
			}).generate(request),
		).rejects.toMatchObject({ code: "protocol_error", retryable: false });
	});

	it("reports a stream that closes without a finish reason as a retryable transport error", async () => {
		await expect(
			new DeepSeekClient({ apiKey: "fake", fetch: async () => response([chunk({ content: "unfinished" })]) }).generate(
				request,
			),
		).rejects.toMatchObject({
			code: "transport_error",
			retryable: true,
			details: { finishReason: null },
			partial: { message: { content: "unfinished", toolCalls: [] } },
		});
	});

	it.each(["", "{", "[]", "null", '"text"'])(
		"returns structurally complete calls with raw arguments %j for the tool pipeline to validate",
		async (argumentsJson) => {
			const result = await new DeepSeekClient({
				apiKey: "fake",
				fetch: async () =>
					response([
						chunk(
							{
								tool_calls: [
									{ index: 0, id: "a", type: "function", function: { name: "read", arguments: argumentsJson } },
								],
							},
							"tool_calls",
						),
					]),
			}).generate(request);
			expect(result.finishReason).toBe("tool_calls");
			expect(result.message.toolCalls).toEqual([{ toolCallId: "a", toolName: "read", argumentsJson }]);
		},
	);

	it("returns a call whose arguments never arrived as an empty string", async () => {
		const result = await new DeepSeekClient({
			apiKey: "fake",
			fetch: async () =>
				response([chunk({ tool_calls: [{ index: 0, id: "a", function: { name: "read" } }] }, "tool_calls")]),
		}).generate(request);
		expect(result.message.toolCalls).toEqual([{ toolCallId: "a", toolName: "read", argumentsJson: "" }]);
	});

	it("rejects a conflicting ID on an existing tool index", async () => {
		await expect(
			new DeepSeekClient({
				apiKey: "fake",
				fetch: async () =>
					response([
						chunk({ tool_calls: [{ index: 0, id: "a", function: { name: "read", arguments: "{" } }] }),
						chunk({ tool_calls: [{ index: 0, id: "b", function: { arguments: "}" } }] }, "tool_calls"),
					]),
			}).generate(request),
		).rejects.toMatchObject({ code: "protocol_error" });
	});

	it("rejects an unsupported model before touching the transport", async () => {
		const fetch = vi.fn<typeof globalThis.fetch>();
		await expect(
			new DeepSeekClient({ apiKey: "fake", fetch }).generate({
				...request,
				// @ts-expect-error Runtime boundary for untyped callers.
				model: "invalid",
			}),
		).rejects.toMatchObject({ code: "config_error", retryable: false, details: { field: "model" } });
		expect(fetch).not.toHaveBeenCalled();
	});
});

describe("DeepSeek cancellation, timeout and no retries", () => {
	it("honors cancellation inside model_end before returning executable calls", async () => {
		const controller = new AbortController();
		const events: ModelEvent[] = [];
		const client = new DeepSeekClient({
			apiKey: "fake",
			fetch: async () =>
				response([
					chunk({ tool_calls: [{ index: 0, id: "a", function: { name: "read", arguments: "{}" } }] }, "tool_calls"),
				]),
		});
		await expect(
			client.generate(request, {
				signal: controller.signal,
				onEvent: (event) => {
					events.push(event);
					if (event.type === "model_end") controller.abort();
				},
			}),
		).rejects.toMatchObject({ code: "cancelled", partial: { message: { toolCalls: [] } } });
		expect(events.filter((event) => event.type === "model_end")).toHaveLength(1);
	});

	it.each(["model_delta", "model_end"] as const)(
		"does not count a blocked %s observer as stream idleness, and cancellation still releases it",
		async (blockedType) => {
			vi.useFakeTimers();
			const controller = new AbortController();
			let settled = false;
			const client = new DeepSeekClient({
				apiKey: "fake",
				firstChunkTimeoutMs: 50,
				streamIdleTimeoutMs: 50,
				fetch: async () => response([chunk({ content: "prefix" }), chunk({}, "stop")]),
			});
			const result = client
				.generate(request, {
					signal: controller.signal,
					onEvent: (event) => {
						if (event.type === blockedType) return new Promise<void>(() => {});
					},
				})
				.catch((error) => {
					settled = true;
					return error;
				});
			await vi.advanceTimersByTimeAsync(1000);
			expect(settled).toBe(false);
			controller.abort();
			await vi.advanceTimersByTimeAsync(0);
			expect(settled).toBe(true);
			expect(await result).toMatchObject({
				code: "cancelled",
				partial: { message: { content: "prefix", toolCalls: [] } },
			});
			expect(vi.getTimerCount()).toBe(0);
		},
	);

	it("keeps billed usage even if the terminal chunk has an unknown finish reason", async () => {
		await expect(
			new DeepSeekClient({
				apiKey: "fake",
				fetch: async () => response([chunk({ content: "prefix" }), chunk({}, "unknown", { usage })]),
			}).generate(request),
		).rejects.toMatchObject({
			code: "protocol_error",
			partial: {
				usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
				usageIncomplete: false,
			},
		});
	});

	it("does not start a pre-cancelled request", async () => {
		const controller = new AbortController();
		controller.abort();
		const fetch = vi.fn<typeof globalThis.fetch>();
		await expect(
			new DeepSeekClient({ apiKey: "fake", fetch }).generate(request, { signal: controller.signal }),
		).rejects.toMatchObject({ code: "cancelled" });
		expect(fetch).not.toHaveBeenCalled();
	});

	it("aborts a pending fetch on the first-chunk timeout and clears all timers", async () => {
		vi.useFakeTimers();
		let aborted = false;
		const order: string[] = [];
		const controller = new AbortController();
		const fetch = vi.fn<typeof globalThis.fetch>(
			(_input, init) =>
				new Promise((_resolve, reject) => {
					init?.signal?.addEventListener(
						"abort",
						() => {
							aborted = true;
							order.push("abort");
							reject(new DOMException("Aborted", "AbortError"));
						},
						{ once: true },
					);
				}),
		);
		const result = new DeepSeekClient({ apiKey: "fake", fetch, firstChunkTimeoutMs: 50, streamIdleTimeoutMs: 1000 })
			.generate(request, {
				signal: controller.signal,
				onFailure(error) {
					order.push(error.code);
				},
				onEvent(event) {
					if (event.type === "model_end") {
						order.push(event.type);
						controller.abort();
					}
				},
			})
			.catch((error) => error);
		await vi.advanceTimersByTimeAsync(51);
		expect(await result).toMatchObject({
			code: "timeout",
			retryable: true,
			details: { timeoutKind: "first_chunk" },
		});
		expect(aborted).toBe(true);
		expect(order).toEqual(["timeout", "abort", "model_end"]);
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("keeps the first-chunk timeout active after response headers until a chunk arrives", async () => {
		vi.useFakeTimers();
		let cancelled = false;
		const fetch: typeof globalThis.fetch = async () =>
			new Response(
				new ReadableStream<Uint8Array>({
					cancel() {
						cancelled = true;
					},
				}),
				{ headers: { "Content-Type": "text/event-stream" } },
			);
		const result = new DeepSeekClient({ apiKey: "fake", fetch, firstChunkTimeoutMs: 50, streamIdleTimeoutMs: 1000 })
			.generate(request)
			.catch((error) => error);
		await vi.advanceTimersByTimeAsync(51);
		expect(await result).toMatchObject({ code: "timeout", details: { timeoutKind: "first_chunk" } });
		expect(cancelled).toBe(true);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("cancels a body that stalls after a visible prefix on the stream-idle timeout", async () => {
		vi.useFakeTimers();
		let cancelled = false;
		const events: ModelEvent[] = [];
		const fetch: typeof globalThis.fetch = async () =>
			new Response(
				new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(chunk({ content: "前缀" }))}\n\n`));
					},
					cancel() {
						cancelled = true;
					},
				}),
				{ headers: { "Content-Type": "text/event-stream" } },
			);
		const result = new DeepSeekClient({ apiKey: "fake", fetch, firstChunkTimeoutMs: 1000, streamIdleTimeoutMs: 50 })
			.generate(request, {
				onEvent: (event) => {
					events.push(event);
				},
			})
			.catch((error) => error);
		await vi.advanceTimersByTimeAsync(51);
		expect(await result).toMatchObject({
			code: "timeout",
			retryable: true,
			details: { timeoutKind: "stream_idle" },
			partial: { message: { content: "前缀" } },
		});
		expect(cancelled).toBe(true);
		expect(events.filter((event) => event.type === "model_delta")).toHaveLength(1);
		expect(events.filter((event) => event.type === "model_end")).toHaveLength(1);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("completes a stream whose total duration exceeds both timeouts while chunks keep arriving", async () => {
		vi.useFakeTimers();
		const encoder = new TextEncoder();
		const frames = [
			...Array.from({ length: 10 }, (_, index) => `data: ${JSON.stringify(chunk({ content: String(index) }))}\n\n`),
			`data: ${JSON.stringify(chunk({}, "stop"))}\n\ndata: [DONE]\n\n`,
		];
		let sent = 0;
		const fetch: typeof globalThis.fetch = async () =>
			new Response(
				new ReadableStream<Uint8Array>(
					{
						async pull(controller) {
							await new Promise((resolve) => setTimeout(resolve, 40));
							if (sent < frames.length) controller.enqueue(encoder.encode(frames[sent++]));
							else controller.close();
						},
					},
					{ highWaterMark: 0 },
				),
				{ headers: { "Content-Type": "text/event-stream" } },
			);
		const result = new DeepSeekClient({ apiKey: "fake", fetch, firstChunkTimeoutMs: 50, streamIdleTimeoutMs: 50 })
			.generate(request)
			.catch((error) => error);
		await vi.advanceTimersByTimeAsync(1000);
		expect(await result).toMatchObject({ finishReason: "stop", message: { content: "0123456789" } });
		expect(vi.getTimerCount()).toBe(0);
	});

	it("does not count slow observer callbacks against the stream-idle timeout", async () => {
		vi.useFakeTimers();
		const result = new DeepSeekClient({
			apiKey: "fake",
			firstChunkTimeoutMs: 50,
			streamIdleTimeoutMs: 50,
			fetch: async () => response([chunk({ content: "a" }), chunk({ content: "b" }), chunk({}, "stop")]),
		})
			.generate(request, {
				onEvent: (event) => {
					if (event.type === "model_delta") return new Promise<void>((resolve) => setTimeout(resolve, 200));
				},
			})
			.catch((error) => error);
		await vi.advanceTimersByTimeAsync(1000);
		expect(await result).toMatchObject({ finishReason: "stop", message: { content: "ab" } });
		expect(vi.getTimerCount()).toBe(0);
	});

	it.each([
		["firstChunkTimeoutMs", 0],
		["firstChunkTimeoutMs", 1.5],
		["streamIdleTimeoutMs", -1],
		["streamIdleTimeoutMs", 2147483648],
	] as const)("rejects invalid %s=%s as a configuration error", (field, value) => {
		expect(() => new DeepSeekClient({ apiKey: "fake", [field]: value })).toThrow(
			expect.objectContaining({ code: "config_error", details: { field } }),
		);
	});

	it("stops further deltas when the user cancels during a callback", async () => {
		const controller = new AbortController();
		const events: ModelEvent[] = [];
		const fetch = vi.fn<typeof globalThis.fetch>(async () =>
			response([chunk({ content: "a" }), chunk({ content: "b" }), chunk({}, "stop")]),
		);
		const task = new DeepSeekClient({ apiKey: "fake", fetch }).generate(request, {
			signal: controller.signal,
			onEvent: (event) => {
				events.push(event);
				if (event.type === "model_delta") controller.abort();
			},
		});
		await expect(task).rejects.toMatchObject({ code: "cancelled", partial: { message: { content: "a" } } });
		expect(events.filter((event) => event.type === "model_delta")).toHaveLength(1);
		expect(fetch).toHaveBeenCalledTimes(1);
	});

	it.each([
		[400, "protocol_error", false],
		[422, "protocol_error", false],
		[401, "config_error", false],
		[402, "config_error", false],
		[404, "transport_error", false],
		[429, "transport_error", true],
		[500, "transport_error", true],
		[502, "transport_error", true],
		[503, "provider_overloaded", true],
		[504, "transport_error", true],
	] as const)(
		"maps HTTP %s to %s (retryable=%s) without retrying or leaking credentials",
		async (status, code, retryable) => {
			const fetch = vi.fn<typeof globalThis.fetch>(
				async () =>
					new Response(JSON.stringify({ error: { message: "secret-test-key", type: "test" } }), {
						status,
						headers: { "Content-Type": "application/json", "Retry-After": "0" },
					}),
			);
			const error: unknown = await new DeepSeekClient({ apiKey: "secret-test-key", fetch })
				.generate(request)
				.catch((error) => error);
			expect(error).toBeInstanceOf(ModelRequestError);
			expect(error).toMatchObject({ code, retryable, details: { httpStatus: status } });
			expect(JSON.stringify(error)).not.toContain("secret-test-key");
			expect(error instanceof Error ? error.message : "").not.toContain("secret-test-key");
			expect(fetch).toHaveBeenCalledTimes(1);
		},
	);

	it("does not retry connection errors or echo the raw error message", async () => {
		const fetch = vi.fn<typeof globalThis.fetch>(async () => {
			throw new Error("secret-test-key");
		});
		const task = new DeepSeekClient({ apiKey: "secret-test-key", fetch }).generate(request);
		await expect(task).rejects.toMatchObject({
			code: "transport_error",
			retryable: true,
			details: { httpStatus: null },
		});
		await expect(task).rejects.not.toThrow("secret-test-key");
		expect(fetch).toHaveBeenCalledTimes(1);
	});

	it("fails a broken stream after a visible prefix without retrying or committing calls", async () => {
		let pulls = 0;
		const fetch = vi.fn<typeof globalThis.fetch>(
			async () =>
				new Response(
					new ReadableStream<Uint8Array>(
						{
							pull(controller) {
								if (pulls++ === 0)
									controller.enqueue(
										new TextEncoder().encode(`data: ${JSON.stringify(chunk({ content: "已显示" }))}\n\n`),
									);
								else controller.error(new Error("connection reset"));
							},
						},
						{ highWaterMark: 0 },
					),
					{ headers: { "Content-Type": "text/event-stream" } },
				),
		);
		await expect(new DeepSeekClient({ apiKey: "fake", fetch }).generate(request)).rejects.toMatchObject({
			code: "transport_error",
			retryable: true,
			partial: { message: { content: "已显示", toolCalls: [] } },
		});
		expect(fetch).toHaveBeenCalledTimes(1);
	});
});

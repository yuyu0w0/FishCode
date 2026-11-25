import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ToolCall } from "../../src/shared/messages.ts";
import type { ToolDefinition, ToolExecutionContext, ToolExecutionOutput } from "../../src/shared/tools.ts";
import {
	executePreparedToolCall,
	prepareToolCall,
	runToolCall,
	ToolPipelineError,
} from "../../src/tool-runtime/prepare-call.ts";
import { ToolRegistry } from "../../src/tool-runtime/registry.ts";

const schema = Type.Object(
	{ path: Type.String({ minLength: 1 }), limit: Type.Optional(Type.Integer({ minimum: 1, default: 200 })) },
	{ additionalProperties: false },
);
const success: ToolExecutionOutput = {
	status: "success",
	sideEffectStatus: "none",
	content: "文件内容",
	details: { lineCount: 3 },
	error: null,
};

function runtime(execute?: ToolDefinition<typeof schema>["execute"]) {
	const registry = new ToolRegistry();
	const controller = new AbortController();
	const context: ToolExecutionContext = {
		sessionId: "session-1",
		runId: "run-1",
		workspaceRoot: "E:/workspace",
		signal: controller.signal,
	};
	const executedPaths: string[] = [];
	registry.register({
		toolName: "read",
		description: "读取文件",
		parametersSchema: schema,
		executionMode: "parallel",
		execute: async (arguments_, executionContext) => {
			executedPaths.push(arguments_.path);
			return execute ? execute(arguments_, executionContext) : success;
		},
	});
	const call: ToolCall = { toolCallId: "call-1", toolName: "read", argumentsJson: '{"path":"a.ts"}' };
	return { registry, controller, context, call, executedPaths };
}

function deferred() {
	let resolve: () => void = () => {
		throw new Error("Promise 尚未初始化");
	};
	const promise = new Promise<void>((complete) => {
		resolve = complete;
	});
	return { promise, resolve };
}

afterEach(() => vi.useRealTimers());

describe("prepareToolCall", () => {
	it("prepares validated arguments without executing a tool or filling optional defaults", () => {
		const { registry, call, executedPaths } = runtime();
		const prepared = prepareToolCall(registry, call);
		expect(prepared).toMatchObject({
			ok: true,
			call: { toolCallId: "call-1", toolName: "read", arguments: { path: "a.ts" } },
		});
		if (!prepared.ok) throw new Error("准备调用失败");
		expect(prepared.call.arguments).not.toHaveProperty("limit");
		expect(executedPaths).toEqual([]);
	});

	it.each(["", "   ", "{", "null", "[]", "[{}]", '"a.ts"', "1", "true"])(
		"rejects invalid or non-object JSON %j without execution",
		async (argumentsJson) => {
			const { registry, call, context, executedPaths } = runtime();
			const result = await runToolCall(registry, { ...call, argumentsJson }, context);
			expect(result).toMatchObject({
				toolCallId: "call-1",
				toolName: "read",
				status: "error",
				sideEffectStatus: "none",
				startedAt: null,
				error: { code: "tool_error", retryable: false },
			});
			expect(result.content).toMatch(/JSON|对象/);
			expect(Number.isNaN(Date.parse(result.finishedAt))).toBe(false);
			expect(executedPaths).toEqual([]);
		},
	);

	it.each([
		"{}",
		'{"path":1}',
		'{"path":""}',
		'{"path":"a.ts","limit":"2"}',
		'{"path":"a.ts","limit":0}',
		'{"path":"a.ts","extra":true}',
	])("rejects schema violations %s without coercion or execution", async (argumentsJson) => {
		const { registry, call, context, executedPaths } = runtime();
		const result = await runToolCall(registry, { ...call, argumentsJson }, context);
		expect(result).toMatchObject({
			status: "error",
			sideEffectStatus: "none",
			error: { code: "tool_error", details: { stage: "validation", issues: expect.any(Array) } },
		});
		expect(result.content).toContain("参数");
		expect(result.content).toMatch(/path|limit|extra/);
		expect(executedPaths).toEqual([]);
	});

	it("rejects an unknown tool with its original name and call identity", async () => {
		const { registry, call, context, executedPaths } = runtime();
		const result = await runToolCall(registry, { ...call, toolName: "search" }, context);
		expect(result).toMatchObject({
			toolCallId: "call-1",
			toolName: "search",
			status: "error",
			sideEffectStatus: "none",
			error: { code: "tool_error" },
		});
		expect(result.content).toContain("search");
		expect(executedPaths).toEqual([]);
	});

	it("leaves the raw call untouched and allows a later corrected call", async () => {
		const { registry, context, call, executedPaths } = runtime();
		const invalid = { ...call, argumentsJson: '{"path":"a.ts","limit":"2"}' };
		expect((await runToolCall(registry, invalid, context)).status).toBe("error");
		expect(invalid.argumentsJson).toBe('{"path":"a.ts","limit":"2"}');
		expect((await runToolCall(registry, { ...call, toolCallId: "call-2" }, context)).status).toBe("success");
		expect(executedPaths).toEqual(["a.ts"]);
	});
});

describe("unified tool execution", () => {
	it("executes a prepared call once, preserving context, content, details and execution timestamps", async () => {
		vi.useFakeTimers();
		vi.setSystemTime("2026-11-01T00:00:00.000Z");
		const { registry, call, context, executedPaths } = runtime(async (arguments_, executionContext) => {
			expect(arguments_).toEqual({ path: "a.ts" });
			expect(executionContext).toBe(context);
			vi.setSystemTime("2026-11-01T00:00:01.000Z");
			return success;
		});
		const prepared = prepareToolCall(registry, call);
		if (!prepared.ok) throw new Error("准备调用失败");
		expect(await executePreparedToolCall(prepared, context)).toEqual({
			toolCallId: "call-1",
			toolName: "read",
			status: "success",
			sideEffectStatus: "none",
			content: "文件内容",
			details: { lineCount: 3 },
			error: null,
			startedAt: "2026-11-01T00:00:00.000Z",
			finishedAt: "2026-11-01T00:00:01.000Z",
		});
		expect(executedPaths).toEqual(["a.ts"]);
	});

	it("awaits before and after hooks in order around the actual execution", async () => {
		const trace: string[] = [];
		const before = deferred();
		const entered = deferred();
		const { registry, call, context, executedPaths } = runtime(async () => {
			trace.push("execute");
			return success;
		});
		const pending = runToolCall(registry, call, context, {
			beforeToolCall: async (prepared, executionContext) => {
				expect(prepared).toMatchObject({ toolCallId: "call-1", arguments: { path: "a.ts" } });
				expect(executionContext).toBe(context);
				trace.push("before");
				entered.resolve();
				await before.promise;
				return { allowed: true };
			},
			afterToolCall: async (result, executionContext) => {
				expect(result).toMatchObject({ status: "success", toolCallId: "call-1" });
				expect(executionContext).toBe(context);
				trace.push("after");
			},
		});
		await entered.promise;
		expect(executedPaths).toEqual([]);
		before.resolve();
		await pending;
		expect(trace).toEqual(["before", "execute", "after"]);
	});

	it("does not run either hook for an invalid call", async () => {
		const { registry, call, context } = runtime();
		const trace: string[] = [];
		await runToolCall(registry, { ...call, argumentsJson: "{}" }, context, {
			beforeToolCall: () => {
				trace.push("before");
				return { allowed: true };
			},
			afterToolCall: () => {
				trace.push("after");
			},
		});
		expect(trace).toEqual([]);
	});

	it("returns a model-readable denial without execution or an after hook", async () => {
		const { registry, call, context, executedPaths } = runtime();
		let afterCount = 0;
		const result = await runToolCall(registry, call, context, {
			beforeToolCall: () => ({ allowed: false, reason: "当前工作区只读" }),
			afterToolCall: () => {
				afterCount++;
			},
		});
		expect(result).toMatchObject({
			status: "error",
			sideEffectStatus: "none",
			startedAt: null,
			error: { code: "tool_error", retryable: false },
		});
		expect(result.content).toContain("当前工作区只读");
		expect(executedPaths).toEqual([]);
		expect(afterCount).toBe(0);
	});

	it("reports a before-hook exception as infrastructure failure with a zero-execution result", async () => {
		const { registry, call, context, executedPaths } = runtime();
		await expect(
			runToolCall(registry, call, context, {
				beforeToolCall: () => {
					throw new Error("钩子故障");
				},
			}),
		).rejects.toMatchObject({
			code: "internal_error",
			retryable: false,
			result: { status: "error", sideEffectStatus: "none", startedAt: null },
		});
		expect(executedPaths).toEqual([]);
	});

	it("keeps a persistence failure classification and does not execute after a failed intent write", async () => {
		const { registry, call, context, executedPaths } = runtime();
		await expect(
			runToolCall(registry, call, context, {
				beforeToolCall: () => {
					throw { code: "persistence_error", message: "磁盘写入失败", retryable: false, details: null };
				},
			}),
		).rejects.toMatchObject({ code: "persistence_error", result: { sideEffectStatus: "none" } });
		expect(executedPaths).toEqual([]);
	});

	it("keeps an ordinary failure and its evidence and still runs the after hook", async () => {
		const { registry, call, context, executedPaths } = runtime(async () => ({
			status: "error",
			sideEffectStatus: "applied",
			content: "命令退出码为 1",
			details: { exitCode: 1, logPath: "/logs/command.log" },
			error: { code: "tool_error", message: "命令失败", retryable: false, details: null },
		}));
		let afterStatus = "";
		const result = await runToolCall(registry, call, context, {
			afterToolCall: (outcome) => {
				afterStatus = outcome.status;
			},
		});
		expect(result).toMatchObject({
			status: "error",
			sideEffectStatus: "applied",
			content: "命令退出码为 1",
			details: { exitCode: 1, logPath: "/logs/command.log" },
			error: { code: "tool_error" },
		});
		expect(afterStatus).toBe("error");
		expect(executedPaths).toEqual(["a.ts"]);
	});

	it("treats an unreported execution exception as unknown effects, calls the after hook, and never retries", async () => {
		const effects: string[] = [];
		const { registry, call, context, executedPaths } = runtime(async () => {
			effects.push("文件已被修改");
			throw new Error("写入后连接断开");
		});
		let afterStatus = "";
		const result = await runToolCall(registry, call, context, {
			afterToolCall: (outcome) => {
				afterStatus = outcome.status;
			},
		});
		expect(result).toMatchObject({
			status: "unknown",
			sideEffectStatus: "unknown",
			error: { code: "tool_error", retryable: false },
		});
		expect(result.startedAt).not.toBeNull();
		expect(result.content).toContain("写入后连接断开");
		expect(afterStatus).toBe("unknown");
		expect(effects).toEqual(["文件已被修改"]);
		expect(executedPaths).toEqual(["a.ts"]);
	});

	it.each([
		[
			"success 却带 error",
			{ ...success, error: { code: "tool_error", message: "失败", retryable: false, details: null } },
		],
		["error 却没有 error", { ...success, status: "error", content: "失败了" }],
		["cancelled 却没有 error", { ...success, status: "cancelled" }],
	] as const)(
		"downgrades a self-contradictory tool result (%s) to unknown instead of trusting it",
		async (_name, output) => {
			const { registry, call, context } = runtime(async () => output);
			const result = await runToolCall(registry, call, context);
			expect(result).toMatchObject({
				status: "unknown",
				sideEffectStatus: "unknown",
				error: { code: "tool_error", details: { stage: "execute", reportedStatus: output.status } },
			});
			expect(result.startedAt).not.toBeNull();
		},
	);

	it("treats an exception from a read-only tool as an ordinary failure without side effects", async () => {
		const registry = new ToolRegistry();
		registry.register({
			toolName: "read",
			description: "读取文件",
			parametersSchema: schema,
			executionMode: "parallel",
			readOnly: true,
			execute: async () => {
				throw new Error("磁盘读取失败");
			},
		});
		const { call, context } = runtime();
		const result = await runToolCall(registry, call, context);
		expect(result).toMatchObject({ status: "error", sideEffectStatus: "none", error: { code: "tool_error" } });
		expect(result.content).toContain("磁盘读取失败");
		expect(result.startedAt).not.toBeNull();
	});

	it("reports unvalidated arguments as a pre-start failure with no side effects", async () => {
		const { registry, context, executedPaths } = runtime();
		const tool = registry.get("read");
		if (!tool) throw new Error("read 未注册");
		const onToolStart = vi.fn();
		const result = await executePreparedToolCall(
			{ ok: true, tool, call: { toolCallId: "call-x", toolName: "read", arguments: { path: 1 } } },
			context,
			{ onToolStart },
		);
		expect(result).toMatchObject({ status: "error", sideEffectStatus: "none", startedAt: null });
		expect(result.error?.details).toMatchObject({ stage: "validation" });
		expect(executedPaths).toEqual([]);
		expect(onToolStart).not.toHaveBeenCalled();
	});

	it("carries the real successful write result when an after hook throws", async () => {
		const { registry, call, context, executedPaths } = runtime(async () => ({
			...success,
			sideEffectStatus: "applied",
			content: "已写入",
			details: { bytesWritten: 12 },
		}));
		const outcome = await runToolCall(registry, call, context, {
			afterToolCall: () => {
				throw new Error("结果记录失败");
			},
		}).catch((error: unknown) => error);
		expect(outcome).toBeInstanceOf(ToolPipelineError);
		expect(outcome).toMatchObject({
			code: "internal_error",
			details: { stage: "afterToolCall" },
			result: {
				status: "success",
				sideEffectStatus: "applied",
				content: "已写入",
				details: { bytesWritten: 12 },
				error: null,
			},
		});
		expect(executedPaths).toEqual(["a.ts"]);
	});

	it("isolates hook mutations from the executable arguments and the returned result", async () => {
		const { registry, call, context, executedPaths } = runtime();
		const result = await runToolCall(registry, call, context, {
			beforeToolCall: (prepared) => {
				Object.assign(prepared.arguments ?? {}, { path: "other.ts" });
				return { allowed: true };
			},
			afterToolCall: (outcome) => {
				Object.assign(outcome, { status: "error", sideEffectStatus: "unknown" });
				Object.assign(outcome.details ?? {}, { lineCount: 999 });
			},
		});
		expect(executedPaths).toEqual(["a.ts"]);
		expect(result).toMatchObject({ status: "success", sideEffectStatus: "none", details: { lineCount: 3 } });
	});

	it("executes the same parameter snapshot approved before an asynchronous hook", async () => {
		const { registry, call, context, executedPaths } = runtime();
		const prepared = prepareToolCall(registry, call);
		if (!prepared.ok) throw new Error("准备调用失败");
		const entered = deferred();
		const release = deferred();
		const pending = executePreparedToolCall(prepared, context, {
			beforeToolCall: async (approved) => {
				expect(approved.arguments).toEqual({ path: "a.ts" });
				entered.resolve();
				await release.promise;
				return { allowed: true };
			},
		});
		await entered.promise;
		Object.assign(prepared.call.arguments ?? {}, { path: "other.ts" });
		Object.assign(prepared.call, { toolCallId: "other-call" });
		release.resolve();
		expect(await pending).toMatchObject({ toolCallId: "call-1", status: "success" });
		expect(executedPaths).toEqual(["a.ts"]);
	});

	it("preserves AppError fields from Error instances in results, hooks and serialized evidence", async () => {
		const error = Object.assign(new Error("磁盘已满"), {
			code: "tool_error" as const,
			retryable: false,
			details: { errno: "ENOSPC" },
		});
		const { registry, call, context } = runtime(async () => ({
			...success,
			status: "error",
			content: "文件写入失败",
			error,
		}));
		let observed: unknown;
		const result = await runToolCall(registry, call, context, {
			afterToolCall: (outcome) => {
				observed = outcome.error;
			},
		});
		const expectedError = {
			code: "tool_error",
			message: "磁盘已满",
			retryable: false,
			details: { errno: "ENOSPC" },
		};
		expect(result.error).toEqual(expectedError);
		expect(observed).toEqual(expectedError);
		expect(JSON.parse(JSON.stringify(result))).toMatchObject({ status: "error", error: expectedError });
	});

	it("does not return until an asynchronous after hook completes", async () => {
		const { registry, call, context } = runtime();
		const entered = deferred();
		const release = deferred();
		let settled = false;
		const pending = runToolCall(registry, call, context, {
			afterToolCall: async () => {
				entered.resolve();
				await release.promise;
			},
		}).then((result) => {
			settled = true;
			return result;
		});
		await entered.promise;
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(settled).toBe(false);
		release.resolve();
		expect(await pending).toMatchObject({ status: "success" });
	});
});

describe("cancellation boundaries", () => {
	it("does not enter hooks or execute when already cancelled", async () => {
		const { registry, call, context, controller, executedPaths } = runtime();
		controller.abort();
		let beforeCount = 0;
		expect(
			await runToolCall(registry, call, context, {
				beforeToolCall: () => {
					beforeCount++;
					return { allowed: true };
				},
			}),
		).toMatchObject({ status: "not_started", sideEffectStatus: "none", startedAt: null, error: { code: "cancelled" } });
		expect(beforeCount).toBe(0);
		expect(executedPaths).toEqual([]);
	});

	it("checks cancellation again after an asynchronous before hook", async () => {
		const { registry, call, context, controller, executedPaths } = runtime();
		const entered = deferred();
		const release = deferred();
		const pending = runToolCall(registry, call, context, {
			beforeToolCall: async () => {
				entered.resolve();
				await release.promise;
				return { allowed: true };
			},
		});
		await entered.promise;
		controller.abort();
		release.resolve();
		expect(await pending).toMatchObject({ status: "not_started", sideEffectStatus: "none", startedAt: null });
		expect(executedPaths).toEqual([]);
	});

	it("waits for started-tool cleanup and preserves reported cancellation effects", async () => {
		const entered = deferred();
		const aborted = deferred();
		const cleanup = deferred();
		const { registry, call, context, controller } = runtime(async (_arguments, executionContext) => {
			executionContext.signal.addEventListener("abort", aborted.resolve, { once: true });
			entered.resolve();
			await aborted.promise;
			await cleanup.promise;
			return {
				status: "cancelled",
				sideEffectStatus: "applied",
				content: "取消前已写入，清理完成",
				details: { bytesWritten: 12 },
				error: { code: "cancelled", message: "主动取消", retryable: false, details: null },
			};
		});
		let settled = false;
		const pending = runToolCall(registry, call, context).then((result) => {
			settled = true;
			return result;
		});
		await entered.promise;
		controller.abort();
		await aborted.promise;
		expect(settled).toBe(false);
		cleanup.resolve();
		expect(await pending).toMatchObject({
			status: "cancelled",
			sideEffectStatus: "applied",
			details: { bytesWritten: 12 },
		});
	});

	it("does not rewrite a completed success when cancellation arrives before its result returns", async () => {
		const { registry, call, context, controller } = runtime(async () => {
			controller.abort();
			return { ...success, sideEffectStatus: "applied" };
		});
		expect(await runToolCall(registry, call, context)).toMatchObject({
			status: "success",
			sideEffectStatus: "applied",
		});
	});
});

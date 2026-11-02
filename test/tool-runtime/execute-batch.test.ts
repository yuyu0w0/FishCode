import { getEventListeners } from "node:events";
import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import type { ToolCall } from "../../src/shared/messages.ts";
import type { ExecutionMode, ToolExecutionContext, ToolExecutionOutput, ToolName } from "../../src/shared/tools.ts";
import { executeBatch, type ToolBatchEvent } from "../../src/tool-runtime/execute-batch.ts";
import { type RegisteredTool, ToolRegistry } from "../../src/tool-runtime/registry.ts";

function deferred<Value>() {
	let resolve: (value: Value) => void = () => {
		throw new Error("Promise 尚未初始化");
	};
	let reject: (reason: unknown) => void = () => {
		throw new Error("Promise 尚未初始化");
	};
	const promise = new Promise<Value>((complete, fail) => {
		resolve = complete;
		reject = fail;
	});
	return { promise, resolve, reject };
}

function successful(label: string): ToolExecutionOutput {
	return { status: "success", sideEffectStatus: "none", content: label, details: { label }, error: null };
}

function calls(labels: readonly string[], toolName: ToolName = "read"): ToolCall[] {
	return labels.map((label) => ({ toolCallId: label, toolName, argumentsJson: JSON.stringify({ label }) }));
}

function runtime(options: { modes?: Partial<Record<ToolName, ExecutionMode>>; registry?: ToolRegistry } = {}) {
	const registry = options.registry ?? new ToolRegistry();
	const controller = new AbortController();
	const context: ToolExecutionContext = {
		sessionId: "session-1",
		runId: "run-1",
		workspaceRoot: "E:/workspace",
		signal: controller.signal,
	};
	const controls = new Map(
		["A", "B", "C", "D", "E"].map((label) => [
			label,
			{ entered: deferred<void>(), finish: deferred<ToolExecutionOutput>(), ended: deferred<void>() },
		]),
	);
	function control(label: string) {
		const value = controls.get(label);
		if (!value) throw new Error(`未配置的测试调用：${label}`);
		return value;
	}
	const started: string[] = [];
	const executionContexts = new Map<string, ToolExecutionContext>();
	const events: ToolBatchEvent[] = [];
	let active = 0;
	let peak = 0;
	for (const toolName of ["read", "bash", "edit", "write"] as const) {
		registry.register({
			toolName,
			description: "受控测试工具",
			parametersSchema: Type.Object({ label: Type.String() }, { additionalProperties: false }),
			executionMode: options.modes?.[toolName] ?? "parallel",
			readOnly: toolName === "read",
			execute: async ({ label }, executionContext) => {
				started.push(label);
				executionContexts.set(label, executionContext);
				active++;
				peak = Math.max(peak, active);
				control(label).entered.resolve();
				try {
					return await control(label).finish.promise;
				} finally {
					active--;
				}
			},
		});
	}
	return {
		registry,
		controller,
		context,
		control,
		started,
		executionContexts,
		events,
		peak: () => peak,
		release: (label: string, output = successful(label)) => control(label).finish.resolve(output),
		onEvent: (event: ToolBatchEvent) => {
			events.push(event);
			control(event.payload.result.toolCallId).ended.resolve();
		},
	};
}

describe("executeBatch preflight", () => {
	it("returns an empty successful batch without invoking hooks or observers", async () => {
		const f = runtime();
		const effects: string[] = [];
		expect(
			await executeBatch(f.registry, [], f.context, {
				hooks: {
					beforeToolCall: () => {
						effects.push("before");
						return { allowed: true };
					},
				},
				onEvent: () => {
					effects.push("event");
				},
			}),
		).toEqual({ outcomes: [], error: null });
		expect(effects).toEqual([]);
	});

	it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])(
		"rejects an invalid maxConcurrency %s before any execution",
		async (maxConcurrency) => {
			const f = runtime();
			const result = await executeBatch(f.registry, calls(["A", "B"]), f.context, {
				maxConcurrency,
				onEvent: f.onEvent,
			});
			expect(result.error).toMatchObject({ code: "config_error", retryable: false });
			expect(result.outcomes).toHaveLength(2);
			expect(
				result.outcomes.map(({ status, sideEffectStatus, startedAt }) => ({ status, sideEffectStatus, startedAt })),
			).toEqual([
				{ status: "not_started", sideEffectStatus: "none", startedAt: null },
				{ status: "not_started", sideEffectStatus: "none", startedAt: null },
			]);
			expect(f.started).toEqual([]);
			expect(f.events).toEqual([]);
		},
	);

	it("rejects an unsupported execution mode before dispatch", async () => {
		const f = runtime();
		const result = await executeBatch(f.registry, calls(["A"]), f.context, {
			// @ts-expect-error 验证非 TypeScript 调用方的配置边界。
			mode: "unlimited",
		});
		expect(result.error).toMatchObject({ code: "config_error" });
		expect(result.outcomes[0]).toMatchObject({ status: "not_started", sideEffectStatus: "none" });
		expect(f.started).toEqual([]);
	});

	it("rejects an entire batch with duplicate IDs before preparing hooks or publishing events", async () => {
		const f = runtime();
		let beforeCount = 0;
		const result = await executeBatch(f.registry, calls(["A", "B", "A"]), f.context, {
			hooks: {
				beforeToolCall: () => {
					beforeCount++;
					return { allowed: true };
				},
			},
			onEvent: f.onEvent,
		});
		expect(result.error).toMatchObject({ code: "protocol_error", retryable: false });
		expect(result.outcomes.map(({ toolCallId, status }) => ({ toolCallId, status }))).toEqual([
			{ toolCallId: "A", status: "not_started" },
			{ toolCallId: "B", status: "not_started" },
			{ toolCallId: "A", status: "not_started" },
		]);
		expect(f.started).toEqual([]);
		expect(beforeCount).toBe(0);
		expect(f.events).toEqual([]);
	});
});

describe("bounded tool scheduling", () => {
	it("prepares the entire batch in input order before starting any tool", async () => {
		const trace: string[] = [];
		class TracingRegistry extends ToolRegistry {
			override get(toolName: string): RegisteredTool | undefined {
				const tool = super.get(toolName);
				if (!tool) return undefined;
				return {
					...tool,
					validate: (arguments_) => {
						trace.push(`prepare:${JSON.stringify(arguments_)}`);
						return tool.validate(arguments_);
					},
					execute: async (arguments_, context) => {
						trace.push("execute");
						return tool.execute(arguments_, context);
					},
				};
			}
		}
		const f = runtime({ registry: new TracingRegistry() });
		for (const label of ["A", "B", "C"]) f.release(label);
		await executeBatch(f.registry, calls(["A", "B", "C"]), f.context);
		expect(trace.slice(0, 4)).toEqual([
			'prepare:{"label":"A"}',
			'prepare:{"label":"B"}',
			'prepare:{"label":"C"}',
			"execute",
		]);
	});

	it("uses a default pool of four and starts queued work only after a slot is free", async () => {
		const f = runtime();
		const pending = executeBatch(f.registry, calls(["A", "B", "C", "D", "E"]), f.context);
		await Promise.all(["A", "B", "C", "D"].map((label) => f.control(label).entered.promise));
		expect(f.started).toEqual(["A", "B", "C", "D"]);
		f.release("A");
		await f.control("E").entered.promise;
		for (const label of ["B", "C", "D", "E"]) f.release(label);
		expect((await pending).error).toBeNull();
		expect(f.peak()).toBe(4);
	});

	it("limits parallel execution to two while emitting B/A and returning A/B/C", async () => {
		const f = runtime();
		const pending = executeBatch(f.registry, calls(["A", "B", "C"]), f.context, {
			maxConcurrency: 2,
			onEvent: f.onEvent,
		});
		await Promise.all([f.control("A").entered.promise, f.control("B").entered.promise]);
		expect(f.started).toEqual(["A", "B"]);
		f.release("B");
		await f.control("C").entered.promise;
		f.release("A");
		await f.control("A").ended.promise;
		f.release("C");
		const result = await pending;
		expect(f.peak()).toBe(2);
		expect(f.events.map((event) => event.payload.result.toolCallId)).toEqual(["B", "A", "C"]);
		expect(result.outcomes.map((outcome) => outcome.toolCallId)).toEqual(["A", "B", "C"]);
		expect(result.error).toBeNull();
	});

	it.each([
		{ mode: "sequential", maxConcurrency: 4, toolMode: "parallel" },
		{ mode: "parallel", maxConcurrency: 4, toolMode: "sequential" },
		{ mode: "parallel", maxConcurrency: 1, toolMode: "parallel" },
	] as const)("runs the whole batch sequentially for %j", async ({ mode, maxConcurrency, toolMode }) => {
		const f = runtime({ modes: { write: toolMode } });
		const input = [...calls(["A"]), ...calls(["B"], "write"), ...calls(["C"])];
		const pending = executeBatch(f.registry, input, f.context, { mode, maxConcurrency });
		await f.control("A").entered.promise;
		expect(f.started).toEqual(["A"]);
		f.release("A");
		await f.control("B").entered.promise;
		expect(f.started).toEqual(["A", "B"]);
		f.release("B");
		await f.control("C").entered.promise;
		f.release("C");
		expect((await pending).outcomes.map((outcome) => outcome.status)).toEqual(["success", "success", "success"]);
		expect(f.peak()).toBe(1);
	});

	it("still respects a sequential tool declaration when that call has invalid arguments", async () => {
		const f = runtime({ modes: { write: "sequential" } });
		const input = [...calls(["A"]), { toolCallId: "B", toolName: "write", argumentsJson: "{}" }, ...calls(["C"])];
		const pending = executeBatch(f.registry, input, f.context);
		await f.control("A").entered.promise;
		expect(f.started).toEqual(["A"]);
		f.release("A");
		await f.control("C").entered.promise;
		f.release("C");
		expect((await pending).outcomes.map((outcome) => outcome.status)).toEqual(["success", "error", "success"]);
		expect(f.peak()).toBe(1);
	});

	it("retains ordinary per-call errors and executes the remaining valid calls", async () => {
		const f = runtime();
		f.release("E");
		const input: ToolCall[] = [
			{ toolCallId: "A", toolName: "missing", argumentsJson: "{}" },
			{ toolCallId: "B", toolName: "read", argumentsJson: "{" },
			{ toolCallId: "C", toolName: "read", argumentsJson: "{}" },
			...calls(["D", "E"]),
		];
		const result = await executeBatch(f.registry, input, f.context, {
			hooks: {
				beforeToolCall: (call) =>
					call.toolCallId === "D" ? { allowed: false, reason: "只读限制" } : { allowed: true },
			},
			onEvent: f.onEvent,
		});
		expect(result.error).toBeNull();
		expect(result.outcomes.map((outcome) => outcome.status)).toEqual(["error", "error", "error", "error", "success"]);
		expect(f.started).toEqual(["E"]);
		expect(f.events).toHaveLength(5);
	});

	it("does not turn a read-only exception into a batch failure or retry it", async () => {
		const f = runtime();
		const pending = executeBatch(f.registry, calls(["A", "B"]), f.context, { mode: "sequential" });
		await f.control("A").entered.promise;
		f.control("A").finish.reject(new Error("读取失败"));
		await f.control("B").entered.promise;
		f.release("B");
		const result = await pending;
		expect(result.error).toBeNull();
		expect(result.outcomes.map((outcome) => outcome.status)).toEqual(["error", "success"]);
		expect(f.started).toEqual(["A", "B"]);
	});

	it("continues after a reported command failure while preserving exit evidence and applied effects", async () => {
		const f = runtime();
		f.release("A", {
			status: "error",
			sideEffectStatus: "applied",
			content: "命令退出码为 1",
			details: { exitCode: 1, logPath: "/logs/A.log" },
			error: { code: "tool_error", message: "命令失败", retryable: false, details: null },
		});
		f.release("B");
		const result = await executeBatch(f.registry, calls(["A", "B"], "bash"), f.context, { mode: "sequential" });
		expect(result.error).toBeNull();
		expect(result.outcomes[0]).toMatchObject({
			status: "error",
			sideEffectStatus: "applied",
			details: { exitCode: 1, logPath: "/logs/A.log" },
		});
		expect(result.outcomes[1]?.status).toBe("success");
		expect(f.started).toEqual(["A", "B"]);
	});
});

describe("batch cancellation and fatal errors", () => {
	it("returns not-started results for every call when preparation itself throws", async () => {
		class BrokenRegistry extends ToolRegistry {
			override get(toolName: string): RegisteredTool | undefined {
				const tool = super.get(toolName);
				if (!tool) return undefined;
				return {
					...tool,
					validate: () => {
						throw new Error("校验器异常");
					},
				};
			}
		}
		const f = runtime({ registry: new BrokenRegistry() });
		const result = await executeBatch(f.registry, calls(["A", "B"]), f.context, { onEvent: f.onEvent });
		expect(result.error).toMatchObject({ code: "internal_error", details: { stage: "prepare" } });
		expect(result.outcomes.map((outcome) => outcome.status)).toEqual(["not_started", "not_started"]);
		expect(f.started).toEqual([]);
		expect(f.events).toHaveLength(2);
	});

	it.each(["success", "cancelled", "fatal"] as const)(
		"removes the parent's abort listener after %s",
		async (ending) => {
			const f = runtime();
			f.release("A");
			if (ending === "cancelled") f.controller.abort();
			expect(getEventListeners(f.controller.signal, "abort")).toHaveLength(0);
			await executeBatch(f.registry, calls(["A"]), f.context, {
				hooks: {
					beforeToolCall: () => {
						if (ending === "fatal") throw new Error("意图记录失败");
						return { allowed: true };
					},
				},
			});
			expect(getEventListeners(f.controller.signal, "abort")).toHaveLength(0);
		},
	);

	it("reports pre-cancelled calls as not started without entering the pipeline hooks", async () => {
		const f = runtime();
		f.controller.abort();
		let beforeCount = 0;
		const result = await executeBatch(f.registry, calls(["A", "B"]), f.context, {
			hooks: {
				beforeToolCall: () => {
					beforeCount++;
					return { allowed: true };
				},
			},
			onEvent: f.onEvent,
		});
		expect(result.error).toMatchObject({ code: "cancelled" });
		expect(result.outcomes.map((outcome) => outcome.status)).toEqual(["not_started", "not_started"]);
		expect(f.started).toEqual([]);
		expect(beforeCount).toBe(0);
		expect(f.events.map((event) => event.payload.result.toolCallId)).toEqual(["A", "B"]);
	});

	it("stops queued work on cancellation and waits for started tools to report their actual effects", async () => {
		const f = runtime();
		let settled = false;
		const pending = executeBatch(f.registry, calls(["A", "B", "C"], "write"), f.context, { maxConcurrency: 2 }).then(
			(result) => {
				settled = true;
				return result;
			},
		);
		await Promise.all([f.control("A").entered.promise, f.control("B").entered.promise]);
		f.controller.abort();
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(settled).toBe(false);
		expect(f.started).toEqual(["A", "B"]);
		expect(f.executionContexts.get("A")?.signal.aborted).toBe(true);
		f.release("A", { ...successful("A"), sideEffectStatus: "applied" });
		f.release("B", {
			status: "cancelled",
			sideEffectStatus: "applied",
			content: "取消前已写入",
			details: { bytesWritten: 12 },
			error: { code: "cancelled", message: "取消", retryable: false, details: null },
		});
		const result = await pending;
		expect(result.error).toMatchObject({ code: "cancelled" });
		expect(result.outcomes.map((outcome) => [outcome.status, outcome.sideEffectStatus])).toEqual([
			["success", "applied"],
			["cancelled", "applied"],
			["not_started", "none"],
		]);
		expect(result.outcomes[2]?.startedAt).toBeNull();
		expect(f.started).toEqual(["A", "B"]);
	});

	it("does not start a tool cancelled while its asynchronous before hook is pending", async () => {
		const f = runtime();
		const entered = deferred<void>();
		const release = deferred<void>();
		const pending = executeBatch(f.registry, calls(["A", "B"]), f.context, {
			maxConcurrency: 1,
			hooks: {
				beforeToolCall: async () => {
					entered.resolve();
					await release.promise;
					return { allowed: true };
				},
			},
		});
		await entered.promise;
		f.controller.abort();
		release.resolve();
		const result = await pending;
		expect(result.outcomes.map((outcome) => outcome.status)).toEqual(["not_started", "not_started"]);
		expect(result.error?.code).toBe("cancelled");
		expect(f.started).toEqual([]);
	});

	it("stops dispatch after unknown write effects without aborting active work, drains it, and never retries", async () => {
		const f = runtime();
		let settled = false;
		const pending = executeBatch(f.registry, calls(["A", "B", "C"], "write"), f.context, {
			maxConcurrency: 2,
			onEvent: f.onEvent,
		}).then((result) => {
			settled = true;
			return result;
		});
		await Promise.all([f.control("A").entered.promise, f.control("B").entered.promise]);
		f.control("B").finish.reject(new Error("写入后结果不明"));
		await f.control("B").ended.promise;
		expect(f.executionContexts.get("A")?.signal.aborted).toBe(false);
		expect(f.controller.signal.aborted).toBe(false);
		expect(settled).toBe(false);
		f.release("A", { ...successful("A"), sideEffectStatus: "applied" });
		const result = await pending;
		expect(result.error).toMatchObject({ code: "tool_error" });
		expect(result.outcomes.map((outcome) => outcome.status)).toEqual(["success", "unknown", "not_started"]);
		expect(result.outcomes[1]?.sideEffectStatus).toBe("unknown");
		expect(f.started).toEqual(["A", "B"]);
		expect(f.events.map((event) => event.payload.result.toolCallId)).toEqual(["B", "A", "C"]);
	});

	it.each(["internal_error", "persistence_error"] as const)(
		"stops on a before-hook %s and returns a result for every call",
		async (code) => {
			const f = runtime();
			const result = await executeBatch(f.registry, calls(["A", "B"]), f.context, {
				mode: "sequential",
				hooks: {
					beforeToolCall: () => {
						throw { code, message: "意图记录失败", retryable: false, details: null };
					},
				},
				onEvent: f.onEvent,
			});
			expect(result.error?.code).toBe(code);
			expect(result.outcomes.map((outcome) => outcome.status)).toEqual(["error", "not_started"]);
			expect(f.started).toEqual([]);
			expect(f.events).toHaveLength(2);
		},
	);

	it("retains an applied result on after-hook failure and does not dispatch the next call", async () => {
		const f = runtime();
		f.release("A", { ...successful("A"), sideEffectStatus: "applied" });
		const result = await executeBatch(f.registry, calls(["A", "B"], "write"), f.context, {
			mode: "sequential",
			hooks: {
				afterToolCall: () => {
					throw new Error("结果落盘失败");
				},
			},
		});
		expect(result.error?.code).toBe("internal_error");
		expect(result.outcomes[0]).toMatchObject({ status: "success", sideEffectStatus: "applied", content: "A" });
		expect(result.outcomes[1]).toMatchObject({ status: "not_started", sideEffectStatus: "none" });
		expect(f.started).toEqual(["A"]);
	});

	it("stops dispatch as soon as unknown effects reach a pending after hook and preserves that first failure", async () => {
		const f = runtime();
		const afterEntered = deferred<void>();
		const afterRelease = deferred<void>();
		f.release("C");
		const pending = executeBatch(f.registry, calls(["A", "B", "C"], "write"), f.context, {
			maxConcurrency: 2,
			hooks: {
				afterToolCall: async (result) => {
					if (result.toolCallId !== "B") return;
					afterEntered.resolve();
					await afterRelease.promise;
					throw new Error("结果记录也失败");
				},
			},
			onEvent: f.onEvent,
		});
		await Promise.all([f.control("A").entered.promise, f.control("B").entered.promise]);
		f.release("B", {
			status: "unknown",
			sideEffectStatus: "unknown",
			content: "写入结果未知",
			details: null,
			error: { code: "tool_error", message: "写入结果未知", retryable: false, details: null },
		});
		await afterEntered.promise;
		f.release("A");
		await f.control("A").ended.promise;
		await new Promise<void>((resolve) => setImmediate(resolve));
		const startedBeforeCleanup = [...f.started];
		afterRelease.resolve();
		const result = await pending;
		expect(startedBeforeCleanup).toEqual(["A", "B"]);
		expect(result.error).toMatchObject({ code: "tool_error", message: "写入结果未知" });
		expect(result.outcomes.map((outcome) => outcome.status)).toEqual(["success", "unknown", "not_started"]);
	});

	it("keeps an observer failure when cancellation and unknown cleanup occur later", async () => {
		const f = runtime();
		const pending = executeBatch(f.registry, calls(["A", "B", "C"], "write"), f.context, {
			maxConcurrency: 2,
			onEvent: (event) => {
				f.onEvent(event);
				throw new Error("观察者先失败");
			},
		});
		await Promise.all([f.control("A").entered.promise, f.control("B").entered.promise]);
		f.release("B");
		await f.control("B").ended.promise;
		f.controller.abort();
		f.control("A").finish.reject(new Error("清理结果未知"));
		const result = await pending;
		expect(result.error).toMatchObject({ code: "internal_error", details: { stage: "onEvent" } });
		expect(result.outcomes.map((outcome) => outcome.status)).toEqual(["unknown", "success", "not_started"]);
		expect(f.started).toEqual(["A", "B"]);
	});

	it("keeps cancellation as the first failure when cleanup later reports unknown effects and an observer throws", async () => {
		const f = runtime();
		const pending = executeBatch(f.registry, calls(["A", "B"], "write"), f.context, {
			maxConcurrency: 1,
			onEvent: () => {
				throw new Error("界面记录失败");
			},
		});
		await f.control("A").entered.promise;
		f.controller.abort();
		f.control("A").finish.reject(new Error("取消后结果未知"));
		const result = await pending;
		expect(result.error?.code).toBe("cancelled");
		expect(result.outcomes.map((outcome) => outcome.status)).toEqual(["unknown", "not_started"]);
		expect(f.started).toEqual(["A"]);
	});
});

describe("batch event delivery", () => {
	it("stops dispatch on an observer failure without losing completed results or retrying events", async () => {
		const f = runtime();
		f.release("A");
		const attempted: string[] = [];
		const result = await executeBatch(f.registry, calls(["A", "B", "C"]), f.context, {
			maxConcurrency: 1,
			onEvent: (event) => {
				attempted.push(event.payload.result.toolCallId);
				throw new Error("观察者异常");
			},
		});
		expect(result.error?.code).toBe("internal_error");
		expect(result.outcomes.map((outcome) => outcome.status)).toEqual(["success", "not_started", "not_started"]);
		expect(attempted).toEqual(["A", "B", "C"]);
		expect(f.started).toEqual(["A"]);
	});

	it("publishes independent snapshots and retains the original queued-call parameters", async () => {
		const f = runtime();
		const input = calls(["A", "B"]);
		f.release("A");
		f.release("B");
		const result = await executeBatch(f.registry, input, f.context, {
			maxConcurrency: 1,
			onEvent: (event) => {
				Object.assign(event.payload.result, { status: "unknown", content: "观察者修改" });
				Object.assign(event.payload.result.details ?? {}, { label: "other" });
				Object.assign(input[1] ?? {}, { argumentsJson: '{"label":"C"}' });
			},
		});
		expect(result.outcomes.map((outcome) => outcome.content)).toEqual(["A", "B"]);
		expect(result.outcomes[0]?.details).toEqual({ label: "A" });
		expect(result.error).toBeNull();
		expect(f.started).toEqual(["A", "B"]);
	});

	it("emits B then A without blocking A on B's observer, and awaits both deliveries before returning", async () => {
		const f = runtime();
		const releaseObserver = deferred<void>();
		let settled = false;
		const pending = executeBatch(f.registry, calls(["A", "B"]), f.context, {
			maxConcurrency: 2,
			onEvent: async (event) => {
				f.onEvent(event);
				if (event.payload.result.toolCallId === "B") await releaseObserver.promise;
			},
		}).then((result) => {
			settled = true;
			return result;
		});
		await Promise.all([f.control("A").entered.promise, f.control("B").entered.promise]);
		f.release("B");
		await f.control("B").ended.promise;
		f.release("A");
		await f.control("A").ended.promise;
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(settled).toBe(false);
		expect(f.events.map((event) => event.payload.result.toolCallId)).toEqual(["B", "A"]);
		releaseObserver.resolve();
		expect((await pending).outcomes.map((outcome) => outcome.toolCallId)).toEqual(["A", "B"]);
	});

	it("honors cancellation requested by a completion observer before starting the next call", async () => {
		const f = runtime();
		f.release("A");
		const result = await executeBatch(f.registry, calls(["A", "B"]), f.context, {
			maxConcurrency: 1,
			onEvent: () => f.controller.abort(),
		});
		expect(result.error?.code).toBe("cancelled");
		expect(result.outcomes.map((outcome) => outcome.status)).toEqual(["success", "not_started"]);
		expect(f.started).toEqual(["A"]);
	});
});

describe("batch stop semantics", () => {
	const unknownOutput: ToolExecutionOutput = {
		status: "unknown",
		sideEffectStatus: "unknown",
		content: "写入结果未知",
		details: null,
		error: { code: "tool_error", message: "写入中断", retryable: false, details: null },
	};

	it("gives the after hook of the triggering unknown result a live signal so it can record the effect", async () => {
		const f = runtime();
		f.release("A", unknownOutput);
		const seen: boolean[] = [];
		const result = await executeBatch(f.registry, calls(["A", "B"], "write"), f.context, {
			mode: "sequential",
			hooks: {
				afterToolCall: (_result, toolContext) => {
					seen.push(toolContext.signal.aborted);
					toolContext.signal.throwIfAborted();
				},
			},
		});
		expect(seen).toEqual([false]);
		expect(result.error).toMatchObject({ code: "tool_error", message: "写入中断" });
		expect(result.outcomes.map((outcome) => outcome.status)).toEqual(["unknown", "not_started"]);
		expect(f.started).toEqual(["A"]);
	});

	it("does not abort a running sibling when another call's observer fails, and lets it finish normally", async () => {
		const f = runtime();
		const pending = executeBatch(f.registry, calls(["A", "B", "C"]), f.context, {
			maxConcurrency: 2,
			onEvent: (event) => {
				f.onEvent(event);
				if (event.payload.result.toolCallId === "B") throw new Error("界面渲染失败");
			},
		});
		await Promise.all([f.control("A").entered.promise, f.control("B").entered.promise]);
		f.release("B");
		await f.control("B").ended.promise;
		expect(f.executionContexts.get("A")?.signal.aborted).toBe(false);
		f.release("A");
		const result = await pending;
		expect(result.error).toMatchObject({ code: "internal_error", details: { stage: "onEvent" } });
		expect(result.outcomes.map((outcome) => outcome.status)).toEqual(["success", "success", "not_started"]);
		expect(f.started).toEqual(["A", "B"]);
	});

	it("does not abort a running sibling after another call reports unknown effects", async () => {
		const f = runtime();
		const pending = executeBatch(f.registry, calls(["A", "B", "C"], "write"), f.context, {
			maxConcurrency: 2,
			onEvent: f.onEvent,
		});
		await Promise.all([f.control("A").entered.promise, f.control("B").entered.promise]);
		f.release("B", unknownOutput);
		await f.control("B").ended.promise;
		expect(f.executionContexts.get("A")?.signal.aborted).toBe(false);
		f.release("A", { ...successful("A"), sideEffectStatus: "applied" });
		const result = await pending;
		expect(result.outcomes.map((outcome) => [outcome.status, outcome.sideEffectStatus])).toEqual([
			["success", "applied"],
			["unknown", "unknown"],
			["not_started", "none"],
		]);
		expect(f.started).toEqual(["A", "B"]);
	});

	it("treats a tool-reported cancellation without user cancellation as an ordinary failure", async () => {
		const f = runtime();
		f.release("A", {
			status: "cancelled",
			sideEffectStatus: "none",
			content: "子进程被外部信号终止",
			details: { signal: "SIGTERM" },
			error: { code: "cancelled", message: "子进程被外部信号终止", retryable: false, details: null },
		});
		f.release("B");
		const result = await executeBatch(f.registry, calls(["A", "B"], "bash"), f.context, { mode: "sequential" });
		expect(f.controller.signal.aborted).toBe(false);
		expect(result.error).toBeNull();
		expect(result.outcomes.map((outcome) => outcome.status)).toEqual(["cancelled", "success"]);
		expect(f.started).toEqual(["A", "B"]);
	});

	it.each(["internal_error", "persistence_error"] as const)(
		"treats a tool-reported %s with known effects as an ordinary failure and keeps dispatching",
		async (code) => {
			const f = runtime();
			f.release("A", {
				status: "error",
				sideEffectStatus: "none",
				content: "读取失败",
				details: null,
				error: { code, message: "工具内部错误", retryable: false, details: null },
			});
			f.release("B");
			const result = await executeBatch(f.registry, calls(["A", "B"]), f.context, { maxConcurrency: 1 });
			expect(result.error).toBeNull();
			expect(result.outcomes.map((outcome) => outcome.status)).toEqual(["error", "success"]);
			expect(result.outcomes[0]?.error?.code).toBe(code);
			expect(f.started).toEqual(["A", "B"]);
		},
	);

	it("still stops the batch when a tool reports cancelled after the user actually cancels", async () => {
		const f = runtime();
		const pending = executeBatch(f.registry, calls(["A", "B"], "bash"), f.context, { mode: "sequential" });
		await f.control("A").entered.promise;
		f.controller.abort();
		expect(f.executionContexts.get("A")?.signal.aborted).toBe(true);
		f.release("A", {
			status: "cancelled",
			sideEffectStatus: "none",
			content: "已终止",
			details: null,
			error: { code: "cancelled", message: "已终止", retryable: false, details: null },
		});
		const result = await pending;
		expect(result.error?.code).toBe("cancelled");
		expect(result.outcomes.map((outcome) => outcome.status)).toEqual(["cancelled", "not_started"]);
		expect(f.started).toEqual(["A"]);
	});
});

import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import type { ToolDefinition, ToolExecutionContext } from "../../src/shared/tools.ts";
import { ToolRegistry } from "../../src/tool-runtime/registry.ts";

const context: ToolExecutionContext = {
	sessionId: "session-1",
	runId: "run-1",
	workspaceRoot: "E:/workspace",
	signal: new AbortController().signal,
};

function readTool() {
	const schema = Type.Object({ path: Type.String(), limit: Type.Optional(Type.Integer()) });
	return {
		toolName: "read",
		description: "读取文件",
		parametersSchema: schema,
		executionMode: "parallel",
		execute: async (arguments_, executionContext) => ({
			status: "success",
			sideEffectStatus: "none",
			content: `${executionContext.runId}:${arguments_.path}:${arguments_.limit ?? 200}`,
			details: null,
			error: null,
		}),
	} satisfies ToolDefinition<typeof schema>;
}

describe("ToolRegistry", () => {
	it("registers differently typed tools and invokes their typed implementations", async () => {
		const registry = new ToolRegistry();
		registry.register(readTool());
		const schema = Type.Object({ command: Type.String() });
		registry.register({
			toolName: "bash",
			description: "执行命令",
			parametersSchema: schema,
			executionMode: "sequential",
			execute: async (arguments_) => ({
				status: "success",
				sideEffectStatus: "none",
				content: arguments_.command.toUpperCase(),
				details: { exitCode: 0 },
				error: null,
			}),
		} satisfies ToolDefinition<typeof schema>);
		expect(await registry.get("read")?.execute({ path: "a.ts", limit: 3 }, context)).toMatchObject({
			content: "run-1:a.ts:3",
		});
		expect(await registry.get("bash")?.execute({ command: "echo ok" }, context)).toMatchObject({
			content: "ECHO OK",
		});
		expect(registry.get("read")?.executionMode).toBe("parallel");
		expect(registry.get("bash")?.executionMode).toBe("sequential");
		expect(registry.get("missing")).toBeUndefined();
	});

	it("rejects duplicates without replacing the original tool", async () => {
		const registry = new ToolRegistry();
		registry.register(readTool());
		expect(() => registry.register({ ...readTool(), description: "替代工具" })).toThrow(
			expect.objectContaining({ code: "config_error", retryable: false }),
		);
		expect(registry.get("read")?.description).toBe("读取文件");
		expect(await registry.get("read")?.execute({ path: "a.ts" }, context)).toMatchObject({
			content: "run-1:a.ts:200",
		});
	});

	it("exports serializable declarations in registration order without runtime fields", () => {
		const registry = new ToolRegistry();
		registry.register(readTool());
		registry.register({ ...readTool(), toolName: "write", executionMode: "sequential" });
		const declarations = registry.getModelTools();
		expect(declarations.map((tool) => tool.toolName)).toEqual(["read", "write"]);
		expect(Object.keys(declarations[0] ?? {}).sort()).toEqual(["description", "parametersSchema", "toolName"]);
		expect(JSON.parse(JSON.stringify(declarations))).toMatchObject([
			{ toolName: "read", parametersSchema: { type: "object", required: ["path"] } },
			{ toolName: "write" },
		]);
	});

	it("keeps declaration and source schema mutations away from the registered validator", () => {
		const registry = new ToolRegistry();
		const tool = readTool();
		registry.register(tool);
		Object.assign(tool.parametersSchema, { required: [] });
		const declaration = registry.getModelTools()[0];
		if (!declaration) throw new Error("缺少工具声明");
		Object.assign(declaration.parametersSchema, { required: [] });
		expect(registry.get("read")?.validate({})).not.toEqual([]);
		expect(registry.getModelTools()[0]?.parametersSchema).toMatchObject({ required: ["path"] });
	});

	it("compiles schemas during registration and rejects an invalid pattern before publishing the tool", () => {
		const registry = new ToolRegistry();
		expect(() =>
			registry.register({ ...readTool(), parametersSchema: Type.Object({ path: Type.String({ pattern: "[" }) }) }),
		).toThrow(expect.objectContaining({ code: "config_error", retryable: false }));
		expect(registry.getModelTools()).toEqual([]);
	});

	it("rejects unvalidated direct execution before invoking a tool", async () => {
		const registry = new ToolRegistry();
		registry.register(readTool());
		await expect(registry.get("read")?.execute({ path: 123 }, context)).rejects.toThrow();
	});

	it("rejects names outside the four built-in tool names at runtime", () => {
		const registry = new ToolRegistry();
		expect(() =>
			// @ts-expect-error 验证非 TypeScript 调用方传入非法工具名的边界。
			registry.register({ ...readTool(), toolName: "search" }),
		).toThrow(expect.objectContaining({ code: "config_error" }));
	});
	it("rejects a non-object root schema because such a tool could never be called", () => {
		const registry = new ToolRegistry();
		for (const parametersSchema of [
			Type.String(),
			Type.Array(Type.String()),
			Type.Union([Type.Object({}), Type.Null()]),
		]) {
			expect(() =>
				registry.register({
					toolName: "read",
					description: "非法根类型",
					parametersSchema,
					executionMode: "parallel",
					execute: async () => ({
						status: "success",
						sideEffectStatus: "none",
						content: "",
						details: null,
						error: null,
					}),
				}),
			).toThrow(expect.objectContaining({ code: "config_error", retryable: false }));
		}
		expect(registry.get("read")).toBeUndefined();
	});
});

import type { TSchema } from "typebox";
import { Compile } from "typebox/compile";
import type { AppError, JsonObject } from "../shared/errors.ts";
import type { ExecutionMode, ToolDefinition, ToolExecutionContext, ToolExecutionOutput } from "../shared/tools.ts";

export type ToolDeclaration = Pick<ToolDefinition, "toolName" | "description" | "parametersSchema">;

export interface ToolValidationIssue {
	readonly instancePath: string;
	readonly keyword: string;
	readonly message: string;
}

/** 用闭包保留 Schema 与执行参数的类型关联，Map 边界只接收待校验的 unknown。 */
export interface RegisteredTool extends ToolDeclaration {
	readonly executionMode: ExecutionMode;
	readonly readOnly: boolean;
	readonly validate: (arguments_: unknown) => readonly ToolValidationIssue[];
	readonly execute: (
		arguments_: unknown,
		context: ToolExecutionContext,
		onStart?: () => void,
	) => Promise<ToolExecutionOutput>;
}

export class ToolRegistryError extends Error implements AppError {
	readonly code = "config_error";
	readonly retryable = false;
	readonly details: JsonObject;

	constructor(message: string, toolName: string, cause?: unknown) {
		super(message, { cause });
		this.name = "ToolRegistryError";
		this.details = { toolName };
	}
}

/** 参数未通过校验就进入 execute：此时工具尚未启动，不存在副作用。 */
export class UnvalidatedArgumentsError extends Error {
	constructor(toolName: string) {
		super(`工具 ${toolName} 收到未经校验的参数`);
		this.name = "UnvalidatedArgumentsError";
	}
}

export class ToolRegistry {
	private readonly tools = new Map<string, RegisteredTool>();

	register<Parameters extends TSchema>(definition: ToolDefinition<Parameters>): void {
		const { toolName, description, executionMode, execute, readOnly = false } = definition;
		if (!["read", "bash", "edit", "write"].includes(toolName)) {
			throw new ToolRegistryError(`不支持的工具名称：${toolName}`, toolName);
		}
		if (this.tools.has(toolName)) throw new ToolRegistryError(`工具名称重复：${toolName}`, toolName);
		// 模型函数声明与调用管线都只接受对象参数，其他根类型的工具永远无法被成功调用。
		if ((definition.parametersSchema as { readonly type?: unknown }).type !== "object") {
			throw new ToolRegistryError(`工具 ${toolName} 的参数 Schema 根类型必须是 object`, toolName);
		}
		try {
			const schema = structuredClone(definition.parametersSchema);
			const validator = Compile<Parameters>(schema);
			this.tools.set(
				toolName,
				Object.freeze({
					toolName,
					description,
					executionMode,
					readOnly,
					get parametersSchema() {
						return structuredClone(schema);
					},
					validate: (arguments_: unknown) =>
						validator.Check(arguments_)
							? []
							: validator.Errors(arguments_).map(({ instancePath, keyword, message }) => ({
									instancePath,
									keyword,
									message,
								})),
					execute: async (arguments_: unknown, context: ToolExecutionContext, onStart?: () => void) => {
						if (!validator.Check(arguments_)) throw new UnvalidatedArgumentsError(toolName);
						try {
							onStart?.();
						} catch {
							// 启动通知属于统计，观察者异常不能改变工具执行。
						}
						return execute(arguments_, context);
					},
				}),
			);
		} catch (cause) {
			throw new ToolRegistryError(`工具 ${toolName} 的 Schema 编译失败`, toolName, cause);
		}
	}

	get(toolName: string): RegisteredTool | undefined {
		return this.tools.get(toolName);
	}

	getModelTools(): readonly ToolDeclaration[] {
		return [...this.tools.values()].map(({ toolName, description, parametersSchema }) => ({
			toolName,
			description,
			parametersSchema,
		}));
	}
}

import { randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { parseEnv } from "node:util";
import { Type } from "typebox";
import { Compile } from "typebox/compile";
import {
	CONTEXT_DEFAULTS,
	type ConfigEnvironment,
	DEEPSEEK_CONTEXT_WINDOWS,
	DEEPSEEK_MODELS,
	DEFAULT_STATE_DIRECTORY_NAME,
	defaultMaxOutputTokens,
	MAX_OUTPUT_TOKENS_LIMIT,
	MAX_TIMEOUT_MS,
	MODEL_DEFAULTS,
	type ModelPreferences,
	REASONING_EFFORTS,
	type ResolvedConfig,
	RUN_DEFAULTS,
	TOOLS_DEFAULTS,
} from "./defaults.ts";

const integer = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const positive = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const timeout = Type.Integer({ minimum: 1, maximum: MAX_TIMEOUT_MS });
const output = Type.Integer({ minimum: 1, maximum: MAX_OUTPUT_TOKENS_LIMIT });
const nullable = <T extends ReturnType<typeof Type.String> | ReturnType<typeof Type.Integer>>(value: T) =>
	Type.Union([value, Type.Null()]);
const modelFields = {
	baseURL: Type.String({ minLength: 1 }),
	model: Type.Enum(DEEPSEEK_MODELS),
	contextWindow: positive,
	maxOutputTokens: nullable(output),
	firstChunkTimeoutMs: timeout,
	streamIdleTimeoutMs: timeout,
	maxRetries: Type.Literal(0),
	retryBaseDelayMs: integer,
	retryMaxDelayMs: integer,
	retryJitterMaxMs: integer,
	thinking: Type.Enum(["enabled", "disabled"]),
	reasoningEffort: Type.Enum(REASONING_EFFORTS),
};
const modelNameSchema = Compile(modelFields.model);
const toolFields = {
	maxConcurrency: positive,
	readDefaultLines: positive,
	readMaxOutputBytes: positive,
	bashDefaultTimeoutMs: timeout,
	bashMaxTimeoutMs: timeout,
	bashPath: nullable(Type.String({ minLength: 1 })),
};
const runFields = { maxTurns: positive, maxToolCalls: integer, maxDurationMs: positive };
const contextFields = {
	contextSafetyMarginTokens: integer,
	keepRecentTokens: integer,
	summaryMaxOutputTokens: output,
	maxSummaryCallsPerPrepare: positive,
};
const strict = { additionalProperties: false };
const settingsSchema = Compile(
	Type.Object(
		{
			schemaVersion: Type.Optional(Type.Literal(1)),
			model: Type.Optional(Type.Partial(Type.Object(modelFields), strict)),
			tools: Type.Optional(Type.Partial(Type.Object(toolFields), strict)),
			run: Type.Optional(Type.Partial(Type.Object(runFields), strict)),
			context: Type.Optional(Type.Partial(Type.Object(contextFields), strict)),
		},
		strict,
	),
);
const effectiveSchema = Compile(
	Type.Object({
		model: Type.Object({ ...modelFields, apiKey: Type.String({ minLength: 1 }) }),
		tools: Type.Object(toolFields),
		run: Type.Object(runFields),
		context: Type.Object(contextFields),
	}),
);

function configError(message: string): never {
	throw Object.assign(new Error(message), { code: "config_error", retryable: false, details: null });
}

export class MissingApiKeyError extends Error {
	readonly code = "config_error";
	readonly retryable = false;
	readonly details = null;
	readonly missingDotenv: string | undefined;

	constructor(message: string, missingDotenv?: string) {
		super(message);
		this.missingDotenv = missingDotenv;
	}
}

async function readOptional(path: string, required = false): Promise<string | undefined> {
	try {
		return await readFile(path, "utf8");
	} catch (error) {
		if (!required && typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT")
			return undefined;
		return configError(`无法读取配置文件 ${path}`);
	}
}

export function resolveStateRoot(env: ConfigEnvironment, cwd = process.cwd()): string {
	return resolve(cwd, env.FISHCODE_HOME?.trim() || join(homedir(), DEFAULT_STATE_DIRECTORY_NAME));
}

async function readSettings(path: string, required = false) {
	const raw = await readOptional(path, required);
	let settings: unknown = {};
	if (raw !== undefined) {
		try {
			settings = JSON.parse(raw.replace(/^\uFEFF/, ""));
		} catch {
			configError(`配置文件 settings.json 不是有效 JSON：${path}`);
		}
	}
	if (!settingsSchema.Check(settings)) {
		const field = settingsSchema.Errors(settings)[0]?.instancePath || "/";
		configError(`settings.json 配置无效，字段 ${field}`);
	}
	return settings;
}

/** 只合并用户刚选的字段，避免把密钥和临时环境覆盖写入全局设置。 */
export async function saveModelPreferences(root: string, changes: Partial<ModelPreferences>) {
	const path = join(root, "settings.json");
	const settings = await readSettings(path);
	const next = { ...settings, model: { ...settings.model, ...changes } };
	if (!settingsSchema.Check(next)) configError("模型偏好无效");
	const pending = join(root, `settings.${randomUUID()}.tmp`);
	try {
		await writeFile(pending, `${JSON.stringify(next, null, 2)}\n`, { flag: "wx", mode: 0o600 });
		await rename(pending, path);
	} catch (error) {
		await rm(pending, { force: true }).catch(() => {});
		throw error;
	}
}

export async function loadConfig(env: ConfigEnvironment, configPath?: string): Promise<ResolvedConfig> {
	const path = configPath ?? join(resolveStateRoot(env), "settings.json");
	const settings = await readSettings(path, configPath !== undefined);
	const dotenvPath = join(dirname(path), ".env");
	const dotenv = await readOptional(dotenvPath);
	const fileEnv = parseEnv(dotenv ?? "");
	const get = (name: string) => (env[name] ?? fileEnv[name])?.trim();
	const number = (name: string, fallback: number | null | undefined) => {
		const value = get(name);
		if (value === undefined) return fallback;
		if (!/^\d+$/.test(value)) configError(`${name} 必须是整数`);
		return Number(value);
	};
	const apiKey = env.DEEPSEEK_API_KEY?.trim() || fileEnv.DEEPSEEK_API_KEY?.trim();
	if (!apiKey)
		throw new MissingApiKeyError(
			`缺少 DEEPSEEK_API_KEY。请设置同名环境变量，或在 ${dotenvPath} 中配置。`,
			dotenv === undefined ? dotenvPath : undefined,
		);
	const modelName = get("DEEPSEEK_MODEL") ?? settings.model?.model ?? MODEL_DEFAULTS.model;
	if (!modelNameSchema.Check(modelName)) configError("配置值无效，字段 /model/model");
	const merged = {
		model: {
			...MODEL_DEFAULTS,
			...settings.model,
			apiKey,
			model: modelName,
			baseURL: get("DEEPSEEK_BASE_URL") ?? settings.model?.baseURL ?? MODEL_DEFAULTS.baseURL,
			contextWindow: number(
				"DEEPSEEK_CONTEXT_WINDOW",
				settings.model?.contextWindow ?? DEEPSEEK_CONTEXT_WINDOWS[modelName],
			),
			maxOutputTokens: number(
				"DEEPSEEK_MAX_OUTPUT_TOKENS",
				settings.model?.maxOutputTokens ?? MODEL_DEFAULTS.maxOutputTokens,
			),
			firstChunkTimeoutMs: number(
				"DEEPSEEK_FIRST_CHUNK_TIMEOUT_MS",
				settings.model?.firstChunkTimeoutMs ?? MODEL_DEFAULTS.firstChunkTimeoutMs,
			),
			streamIdleTimeoutMs: number(
				"DEEPSEEK_STREAM_IDLE_TIMEOUT_MS",
				settings.model?.streamIdleTimeoutMs ?? MODEL_DEFAULTS.streamIdleTimeoutMs,
			),
			thinking: get("DEEPSEEK_THINKING") ?? settings.model?.thinking ?? MODEL_DEFAULTS.thinking,
			reasoningEffort:
				get("DEEPSEEK_REASONING_EFFORT") ?? settings.model?.reasoningEffort ?? MODEL_DEFAULTS.reasoningEffort,
		},
		tools: {
			...TOOLS_DEFAULTS,
			...settings.tools,
			bashPath: get("FISHCODE_BASH_PATH") ?? settings.tools?.bashPath ?? null,
		},
		run: { ...RUN_DEFAULTS, ...settings.run },
		context: { ...CONTEXT_DEFAULTS, ...settings.context },
	};
	if (!effectiveSchema.Check(merged))
		configError(`配置值无效，字段 ${effectiveSchema.Errors(merged)[0]?.instancePath || "/"}`);
	const { model, tools, context } = merged;
	try {
		const url = new URL(model.baseURL);
		if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash)
			throw new Error();
	} catch {
		configError("DEEPSEEK_BASE_URL 必须是有效的 HTTP(S) 服务地址");
	}
	if (tools.bashPath && !isAbsolute(tools.bashPath)) configError("FISHCODE_BASH_PATH 必须为绝对路径");
	if (tools.bashDefaultTimeoutMs > tools.bashMaxTimeoutMs) configError("Bash 默认超时不能超过最大超时");
	const maxOutput = model.maxOutputTokens ?? defaultMaxOutputTokens(model.thinking, model.reasoningEffort);
	if (model.contextWindow - maxOutput - context.contextSafetyMarginTokens <= 0)
		configError("主请求输入预算必须大于零，请检查窗口、输出上限和安全余量");
	if (model.contextWindow - context.summaryMaxOutputTokens - context.contextSafetyMarginTokens <= 0)
		configError("摘要输入预算必须大于零，请检查窗口、摘要输出上限和安全余量");
	const preferenceOverrides: ResolvedConfig["preferenceOverrides"][number][] = [];
	for (const [field, name] of [
		["model", "DEEPSEEK_MODEL"],
		["thinking", "DEEPSEEK_THINKING"],
		["reasoningEffort", "DEEPSEEK_REASONING_EFFORT"],
	] as const) {
		if (get(name) === undefined) continue;
		const source = env[name] === undefined ? "用户 .env" : "进程环境变量";
		preferenceOverrides.push({ field, source: `${source} ${name}`, value: model[field] });
	}
	return { ...merged, preferenceOverrides };
}

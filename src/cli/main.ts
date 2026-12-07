#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { relative, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { AgentLoop, type AgentRunInput } from "../agent/agent-loop.ts";
import { buildSystemPrompt } from "../agent/system-prompt.ts";
import { DEEPSEEK_MODELS } from "../config/defaults.ts";
import { resolveStateRoot } from "../config/load-config.ts";
import { Compactor } from "../context/compactor.ts";
import { DefaultContextManager } from "../context/manager.ts";
import { DeepSeekClient } from "../model/deepseek-client.ts";
import type { ModelClient } from "../model/types.ts";
import { createWorkspace } from "../platform/workspace.ts";
import { JsonlStore } from "../session/jsonl-store.ts";
import { SessionManager } from "../session/session-manager.ts";
import type { RunResult, SteerMessage } from "../shared/runs.ts";
import { executeBatch } from "../tool-runtime/execute-batch.ts";
import { createBuiltinToolRegistry } from "../tools/index.ts";
import { COMMAND_HELP, EFFORT_CHOICES, exitCode, startupArguments, verifyContinuation } from "./commands.ts";
import { type InterruptSignals, loadStartupConfig } from "./first-run-setup.ts";
import { CliRenderer } from "./render.ts";

type ModelSelection = "model" | "effort";

function pickOption<T extends string>(choices: readonly T[], input: string): T | undefined {
	return /^\d+$/.test(input) ? choices[Number(input) - 1] : choices.find((choice) => choice === input);
}

interface CliOptions {
	readonly cwd?: string;
	readonly env?: NodeJS.ProcessEnv;
	readonly input?: Readable;
	readonly write?: (text: string) => void;
	readonly writeError?: (text: string) => void;
	readonly signals?: InterruptSignals;
	readonly terminal?: boolean;
	readonly model?: ModelClient;
}

export async function runCli(argv: readonly string[], options: CliOptions = {}): Promise<number> {
	const {
		cwd = process.cwd(),
		env = process.env,
		input = process.stdin,
		signals = process,
		model,
		terminal = Boolean(process.stdin.isTTY && process.stdout.isTTY),
	} = options;
	const write =
		options.write ??
		((text) => {
			process.stdout.write(text);
		});
	const writeError =
		options.writeError ??
		((text) => {
			process.stderr.write(text);
		});
	let secret: string | undefined;
	const redact = (text: string) => (secret ? text.replaceAll(secret, "[已隐藏]") : text);
	function report(error: unknown) {
		const message = error instanceof Error ? error.message : String(error);
		writeError(`${redact(message)}\n`);
	}
	const renderer = new CliRenderer((text) => write(redact(text)));
	let starting = true;
	try {
		const args = startupArguments(argv);
		const stateRoot = resolveStateRoot(env, cwd);
		const config = await loadStartupConfig(
			{ ...env, FISHCODE_HOME: stateRoot },
			terminal && args.prompt === undefined ? { input, write, signals } : undefined,
		);
		if (!config) return 130;
		secret = config.model.apiKey;
		const workspace = await createWorkspace(resolve(cwd, args.workspace ?? "."));
		const workspaceRoot = await workspace.resolveDirectory();
		const platform = process.platform;
		if (platform !== "win32" && platform !== "linux" && platform !== "darwin")
			throw new Error(`FishCode 暂不支持 ${platform}`);
		let projectRules: string | null = null;
		try {
			const rules = await workspace.resolveFile("AGENTS.md", "read");
			projectRules = await readFile(rules.path, "utf8");
		} catch (error) {
			if (typeof error !== "object" || error === null || !("code" in error) || error.code !== "ENOENT") throw error;
		}
		const registry = createBuiltinToolRegistry(workspace, { config: config.tools });
		const systemPrompt = buildSystemPrompt({
			workspaceRoot,
			platform,
			shell: platform === "win32" ? "git-bash" : "bash",
			projectRules,
			toolNames: registry.getModelTools().map((tool) => tool.toolName),
		});
		const client = model ?? new DeepSeekClient(config.model);
		const contextOptions = { ...config.context, contextWindow: config.model.contextWindow };
		let modelOptions = {
			model: config.model.model,
			thinking: config.model.thinking,
			reasoningEffort: config.model.reasoningEffort,
			...(config.model.maxOutputTokens === null ? {} : { maxOutputTokens: config.model.maxOutputTokens }),
		};
		const context = new DefaultContextManager(contextOptions);
		const modelTools = registry.getModelTools();
		const systemMessage = {
			role: "system",
			messageId: "system",
			createdAt: new Date().toISOString(),
			content: systemPrompt,
		} as const;
		const startupSnapshot = { sessionId: "startup", historyVersion: 0, checkpoint: null, messages: [systemMessage] };
		const validateModelOptions = (options: typeof modelOptions) =>
			context.preview(startupSnapshot, { ...options, tools: modelTools }, new AbortController().signal);
		await validateModelOptions(modelOptions);
		const store = new JsonlStore(stateRoot);
		const history = new SessionManager(store);
		const loop = new AgentLoop({
			model: client,
			registry,
			systemPrompt,
			context,
			compactor: new Compactor(client, contextOptions),
			history,
			limits: config.run,
			maxToolConcurrency: config.tools.maxConcurrency,
			executeBatch,
			events: renderer,
			waitForEvents: true,
			clock: {
				nowMs: () => performance.now(),
				nowIso: () => new Date().toISOString(),
				sleep: async (ms, signal) => {
					await sleep(ms, undefined, { signal });
				},
			},
		});
		const openSession = async (id: string) => {
			const root = await store.readWorkspaceRoot(id);
			if (relative(workspaceRoot, root) !== "") {
				throw Object.assign(new Error("指定的会话属于另一个工作区"), { code: "config_error" });
			}
			const recovery = await history.recover(id);
			const snapshot = args.prompt === undefined ? await history.readSnapshot(id) : undefined;
			renderer.line(`已打开会话 ${id}`);
			renderer.recovery(recovery);
			if (snapshot) renderer.transcript(snapshot.messages);
		};
		const createSession = async (id: string) => {
			const now = new Date().toISOString();
			await store.create({ schemaVersion: 1, sessionId: id, workspaceRoot, createdAt: now, updatedAt: now });
			renderer.line(`已创建会话 ${id}`);
		};
		type SessionList = Awaited<ReturnType<JsonlStore["listSessions"]>>;
		let sessionId = args.session ?? randomUUID();
		starting = false;
		const startupSessions =
			terminal && !args.session && args.prompt === undefined ? await store.listSessions(workspaceRoot) : [];
		if (args.session) {
			try {
				await openSession(sessionId);
			} catch (error) {
				if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") {
					throw Object.assign(new Error(`没有找到会话 ${sessionId}`), { code: "config_error" });
				}
				throw error;
			}
		} else if (!startupSessions.length) {
			await createSession(sessionId);
		}
		const cancel = () => {
			const active = loop.getRunState(sessionId);
			if (!active) renderer.line("当前没有运行中的任务");
			else if (loop.cancel(sessionId, active.runId)) renderer.line("正在取消任务，等待清理");
			else renderer.line("任务正在清理");
		};
		const run = async (prompt: string, continuation?: AgentRunInput["continuation"]) => {
			const result = await loop.run({
				sessionId,
				workspaceRoot,
				prompt,
				modelOptions,
				...(continuation ? { continuation } : {}),
			});
			renderer.finish(result);
			return result;
		};
		if (args.prompt !== undefined) {
			signals.on("SIGINT", cancel);
			try {
				return exitCode(await run(args.prompt));
			} finally {
				signals.off("SIGINT", cancel);
			}
		}

		const readline = createInterface({
			input,
			crlfDelay: Number.POSITIVE_INFINITY,
			terminal,
			...(terminal ? { output: process.stdout } : {}),
		});
		const drafts = new Map<string, (SteerMessage & { runId: string | null })[]>();
		let active: Promise<void> | null = null;
		let selection: { kind: "session"; sessions: SessionList; atStartup: boolean } | { kind: ModelSelection } | null =
			null;
		let quitting = false;
		let exitStatus = 0;
		let lines = Promise.resolve();
		const requestExit = () => {
			if (quitting) return;
			quitting = true;
			if (active) cancel();
			readline.close();
		};
		const interrupt = () => {
			if (active) cancel();
			else requestExit();
		};
		const prompt = () => {
			if (terminal && !quitting && !active && !selection) write("FishCode> ");
		};
		function showSessionSelection(sessions: SessionList, atStartup = false) {
			selection = { kind: "session", sessions, atStartup };
			if (atStartup) renderer.line("0. 新建会话");
			for (const [index, item] of sessions.entries())
				renderer.line(`${index + 1}. ${item.sessionId}  ${item.lastRecordedAt}  ${item.preview || "空会话"}`);
			renderer.line(atStartup ? "输入会话编号或 ID，输入 0 新建会话，/cancel 退出" : "输入会话编号或 ID，回车取消");
		}
		function showModelSelection(kind: ModelSelection) {
			selection = { kind };
			const choices = kind === "model" ? DEEPSEEK_MODELS : EFFORT_CHOICES;
			const effort = modelOptions.thinking === "disabled" ? "off" : modelOptions.reasoningEffort;
			const current = kind === "model" ? modelOptions.model : effort;
			renderer.line(kind === "model" ? "选择模型" : "选择推理强度，off 关闭思考");
			for (const [index, choice] of choices.entries())
				renderer.line(`${index + 1}. ${choice}${choice === current ? "（当前）" : ""}`);
			renderer.line("输入编号或名称，回车取消");
		}
		async function applyModelSelection(kind: ModelSelection, value: string): Promise<boolean> {
			let next: typeof modelOptions;
			let notice: string;
			if (kind === "model") {
				const model = pickOption(DEEPSEEK_MODELS, value);
				if (!model) return false;
				next = { ...modelOptions, model };
				notice = `模型已设为 ${model}`;
			} else {
				const effort = pickOption(EFFORT_CHOICES, value);
				if (!effort) return false;
				next =
					effort === "off"
						? { ...modelOptions, thinking: "disabled" }
						: { ...modelOptions, thinking: "enabled", reasoningEffort: effort };
				notice = effort === "off" ? "已关闭思考" : `推理强度已设为 ${effort}`;
			}
			await validateModelOptions(next);
			modelOptions = next;
			renderer.line(notice);
			return true;
		}
		function startRun(
			text: string,
			continuation?: AgentRunInput["continuation"],
			carriedDrafts: readonly SteerMessage[] = [],
		) {
			const id = sessionId;
			const resent = !continuation ? drafts.get(id)?.find((draft) => draft.content === text) : undefined;
			active = run(text, continuation)
				.then(async (result: RunResult) => {
					if (carriedDrafts.length || resent) {
						// 按已保存的接收或应用记录清除草稿，失败前未保存的原文仍可重发。
						const entries = await store.readEntries(id).catch(() => []);
						const stored = new Set<string>();
						for (const entry of entries) {
							if (entry.type === "steer_queued") stored.add(entry.payload.steer.steerId);
							if (entry.type === "run_end")
								for (const steer of entry.payload.result.unappliedSteers) stored.add(steer.steerId);
							if (
								resent &&
								entry.type === "message_committed" &&
								entry.runId === result.runId &&
								entry.payload.message.role === "user" &&
								!entry.payload.message.messageId.startsWith("steer:") &&
								entry.payload.message.content === text
							) {
								stored.add(resent.steerId);
							}
						}
						drafts.set(
							id,
							(drafts.get(id) ?? []).filter(
								(steer) => (steer !== resent && !carriedDrafts.includes(steer)) || !stored.has(steer.steerId),
							),
						);
					}
					if (quitting && result.stopReason !== "cancelled") exitStatus = exitCode(result);
				})
				.catch((error) => {
					exitStatus = 1;
					report(error);
				})
				.finally(() => {
					active = null;
					const remaining = drafts.get(id) ?? [];
					if (remaining.length && !quitting)
						renderer.line(`有 ${remaining.length} 条未提交草稿，可重发或在 /continue 时接上`);
					prompt();
				});
		}
		async function onLine(line: string) {
			if (quitting) return;
			const text = line.trim();
			if (text === "/exit") {
				requestExit();
				return;
			}
			if (text === "/help") {
				renderer.line("FishCode 交互命令");
				for (const [usage, description] of COMMAND_HELP) renderer.line(`${usage}  ${description}`);
				prompt();
				return;
			}
			if (selection) {
				if (selection.kind !== "session") {
					if (!text || text === "/cancel") renderer.line("已取消选择");
					else if (!(await applyModelSelection(selection.kind, text))) {
						renderer.line("无效的选项，请输入编号或名称，回车可取消");
						return;
					}
					selection = null;
					prompt();
					return;
				}
				const { sessions, atStartup } = selection;
				if (atStartup && text === "/cancel") {
					requestExit();
					return;
				}
				if (!atStartup && (!text || text === "/cancel")) {
					selection = null;
					renderer.line("已取消选择会话");
					prompt();
					return;
				}
				const chosen = /^\d+$/.test(text)
					? sessions[Number(text) - 1]
					: sessions.find((item) => item.sessionId === text);
				if (!chosen && !(atStartup && text === "0")) {
					renderer.line(
						atStartup ? "无效的会话选择。请输入会话编号或 ID，或者输入 0 新建" : "请输入会话编号或 ID，回车可取消",
					);
					return;
				}
				try {
					if (chosen) {
						await openSession(chosen.sessionId);
						sessionId = chosen.sessionId;
					} else {
						await createSession(sessionId);
					}
				} catch (error) {
					report(error);
					if (atStartup) {
						renderer.line("请选择其他会话，输入 0 新建，或输入 /cancel 退出");
						return;
					}
				}
				selection = null;
				prompt();
				return;
			}
			if (text === "/cancel") {
				cancel();
				prompt();
				return;
			}
			const modelCommand = /^\/(model|effort)(?:\s+(.+))?$/.exec(text);
			const setting = modelCommand?.[1];
			if (setting === "model" || setting === "effort") {
				if (active) {
					renderer.line("请等待当前任务结束");
					return;
				}
				const value = modelCommand?.[2];
				if (!value) showModelSelection(setting);
				else {
					if (!(await applyModelSelection(setting, value))) renderer.line(`无效的选项，输入 /${setting} 查看选项`);
					prompt();
				}
				return;
			}
			if (text === "/resume" || text === "/continue" || text === "/context") {
				if (active) {
					renderer.line("请等待当前任务结束");
					return;
				}
				if (text === "/context") {
					const { usage, snapshot } = await history.readContextStatus(sessionId);
					if (quitting) return;
					if (usage) renderer.contextUsage(usage);
					const { estimatedInputTokens, inputBudgetTokens } = context.inspect(
						{ ...snapshot, messages: [systemMessage, ...snapshot.messages] },
						{ ...modelOptions, tools: modelTools },
						new AbortController().signal,
					);
					if (!usage) renderer.contextEstimate(estimatedInputTokens, inputBudgetTokens);
					renderer.contextRemaining(estimatedInputTokens, inputBudgetTokens);
					prompt();
					return;
				}
				if (text === "/resume") {
					const sessions = await store.listSessions(workspaceRoot);
					if (!sessions.length) {
						renderer.line("当前工作区没有历史会话");
						prompt();
						return;
					}
					showSessionSelection(sessions);
					return;
				}
				const task = await history.findContinuation(sessionId);
				if (quitting) return;
				if (!task) {
					renderer.line("当前会话没有待续接任务");
					prompt();
					return;
				}
				const queuedIds = new Set(task.steers.map((steer) => steer.steerId));
				const carriedDrafts = (drafts.get(sessionId) ?? []).filter(
					(steer) => steer.runId && task.runIds.includes(steer.runId) && !queuedIds.has(steer.steerId),
				);
				renderer.line(`继续任务 ${task.prompt}`);
				startRun(
					`继续上次任务：\n${task.prompt}`,
					{
						fromRunId: task.runId,
						steers: [...task.steers, ...carriedDrafts],
						verify: verifyContinuation(task.checks, workspace, registry, { sessionId, workspaceRoot }),
					},
					carriedDrafts,
				);
				return;
			}
			if (/^\/[a-z]+$/.test(text)) {
				renderer.line(`未知命令 ${text}，输入 /help 查看用法`);
				prompt();
				return;
			}
			if (!text) {
				prompt();
				return;
			}
			if (!active) {
				startRun(line);
				return;
			}
			const state = loop.getRunState(sessionId);
			const receipt = state && loop.steer(sessionId, state.runId, line);
			if (receipt?.accepted) {
				renderer.line("补充已接收，等待当前任务应用");
				return;
			}
			const pending = drafts.get(sessionId) ?? [];
			pending.push({
				steerId: randomUUID(),
				content: line,
				receivedAt: new Date().toISOString(),
				runId: state?.runId ?? null,
			});
			drafts.set(sessionId, pending);
			renderer.line("输入未提交，已保留为草稿");
		}
		readline.on("line", (line) => {
			lines = lines
				.then(() => onLine(line))
				.catch((error) => {
					report(error);
					prompt();
				});
		});
		readline.on("SIGINT", interrupt);
		signals.on("SIGINT", interrupt);
		try {
			if (startupSessions.length) showSessionSelection(startupSessions, true);
			else prompt();
			await new Promise<void>((done) => readline.once("close", done));
			await lines;
			await active;
			return exitStatus;
		} finally {
			signals.off("SIGINT", interrupt);
			readline.close();
		}
	} catch (error) {
		report(error);
		return starting || (typeof error === "object" && error !== null && "code" in error && error.code === "config_error")
			? 2
			: 1;
	}
}

if (
	process.argv[1] &&
	(import.meta.main || relative(fileURLToPath(import.meta.url), resolve(process.argv[1])) === "")
) {
	process.exitCode = await runCli(process.argv.slice(2));
}

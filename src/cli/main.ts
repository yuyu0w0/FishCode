#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { relative, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { ProcessTerminal, type Terminal } from "@earendil-works/pi-tui";
import { AgentLoop } from "../agent/agent-loop.ts";
import { buildSystemPrompt } from "../agent/system-prompt.ts";
import { resolveStateRoot, saveModelPreferences } from "../config/load-config.ts";
import { Compactor } from "../context/compactor.ts";
import { DefaultContextManager } from "../context/manager.ts";
import { exitCode } from "../interaction/commands.ts";
import { InteractionController, type ModelOptions } from "../interaction/controller.ts";
import { DeepSeekClient } from "../model/deepseek-client.ts";
import type { ModelClient } from "../model/types.ts";
import { createWorkspace } from "../platform/workspace.ts";
import { JsonlStore } from "../session/jsonl-store.ts";
import { SessionManager } from "../session/session-manager.ts";
import { executeBatch } from "../tool-runtime/execute-batch.ts";
import { createBuiltinToolRegistry } from "../tools/index.ts";
import { startupArguments } from "./arguments.ts";
import { type InterruptSignals, loadStartupConfig } from "./first-run-setup.ts";
import { createLineUi } from "./line-ui.ts";
import { CliRenderer, errorMessage, terminalText } from "./render.ts";
import { startTui } from "./tui.ts";

export interface CliOptions {
	readonly cwd?: string;
	readonly env?: NodeJS.ProcessEnv;
	readonly input?: Readable;
	readonly write?: (text: string) => void;
	readonly writeError?: (text: string) => void;
	readonly signals?: InterruptSignals;
	readonly terminal?: boolean | { readonly stdin: boolean; readonly stdout: boolean };
	readonly tuiTerminal?: Terminal;
	readonly model?: ModelClient;
}

export async function runCli(argv: readonly string[], options: CliOptions = {}): Promise<number> {
	const {
		cwd = process.cwd(),
		env = process.env,
		input = process.stdin,
		signals = process,
		model,
		terminal: tty = { stdin: process.stdin.isTTY, stdout: process.stdout.isTTY },
	} = options;
	const terminal = typeof tty === "boolean" ? tty : Boolean(tty.stdin && tty.stdout);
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
	let secret = env.DEEPSEEK_API_KEY?.trim();
	let tui: Awaited<ReturnType<typeof startTui>> | undefined;
	const redact = (text: string) => {
		const safe = terminalText(text);
		return secret ? safe.replaceAll(secret, "[已隐藏]") : safe;
	};
	function report(error: unknown) {
		if (tui) return tui.report(error);
		writeError(`${redact(errorMessage(error))}\n`);
	}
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
		const renderer = new CliRenderer((text) => write(redact(text)), secret);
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
		const modelOptions = {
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
		const validateModelOptions = (options: ModelOptions) =>
			context.preview(startupSnapshot, { ...options, tools: modelTools }, new AbortController().signal);
		await validateModelOptions(modelOptions);
		if (terminal && args.prompt === undefined && !args["no-tui"]) {
			try {
				tui = await startTui(options.tuiTerminal ?? new ProcessTerminal(), workspaceRoot, redact, secret);
			} catch (error) {
				report(`TUI 初始化失败，已切换到逐行模式。 ${errorMessage(error)}`);
			}
		}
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
			events: tui?.events ?? renderer,
			waitForEvents: true,
			publishContextUpdates: !!tui,
			clock: {
				nowMs: () => performance.now(),
				nowIso: () => new Date().toISOString(),
				sleep: async (ms, signal) => {
					await sleep(ms, undefined, { signal });
				},
			},
		});
		let closeInput = () => {};
		const ui =
			tui?.ui ??
			createLineUi({
				renderer,
				prompt: () => {
					if (terminal) write("FishCode> ");
				},
				report,
				close: () => closeInput(),
			});
		const controller = new InteractionController({
			ui,
			loop,
			store,
			history,
			context,
			registry,
			workspace,
			workspaceRoot,
			systemMessage,
			modelTools,
			modelOptions,
			validateModelOptions,
			preferenceOverrides: config.preferenceOverrides,
			savePreferences: (changes) => saveModelPreferences(stateRoot, changes),
			sessionId: args.session ?? randomUUID(),
		});
		starting = false;
		const startupSessions =
			terminal && !args.session && args.prompt === undefined ? await store.listSessions(workspaceRoot) : [];
		if (args.session) {
			try {
				await controller.openSession(controller.sessionId, { showHistory: args.prompt === undefined });
			} catch (error) {
				if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") {
					throw Object.assign(new Error(`没有找到会话 ${controller.sessionId}`), { code: "config_error" });
				}
				throw error;
			}
		} else if (!startupSessions.length) {
			await controller.createSession(controller.sessionId);
		}
		// 单次请求直接使用任务循环，沿用文本输出和退出码。
		if (args.prompt !== undefined) {
			const cancel = () => controller.cancel();
			signals.on("SIGINT", cancel);
			try {
				const result = await loop.run({
					sessionId: controller.sessionId,
					workspaceRoot,
					prompt: args.prompt,
					modelOptions,
				});
				renderer.finish(result);
				return exitCode(result);
			} finally {
				signals.off("SIGINT", cancel);
			}
		}

		const interrupt = () => controller.interrupt();
		signals.on("SIGINT", interrupt);
		try {
			controller.startInteraction(startupSessions);
			if (tui) await tui.read(controller);
			else {
				const readline = createInterface({
					input,
					crlfDelay: Number.POSITIVE_INFINITY,
					terminal,
					...(terminal && !options.write ? { output: process.stdout } : {}),
				});
				closeInput = () => readline.close();
				readline.on("line", (line) => {
					void controller.submit(line);
				});
				readline.on("SIGINT", interrupt);
				await new Promise<void>((done) => readline.once("close", done));
			}
			const status = await controller.settle();
			return tui?.stop() ? 1 : status;
		} finally {
			signals.off("SIGINT", interrupt);
			closeInput();
		}
	} catch (error) {
		report(error);
		return starting || (typeof error === "object" && error !== null && "code" in error && error.code === "config_error")
			? 2
			: 1;
	} finally {
		const failure = tui?.stop();
		if (failure) writeError(`TUI 渲染失败，已停止交互。 ${redact(failure.message)}\n`);
	}
}

if (
	process.argv[1] &&
	(import.meta.main || relative(fileURLToPath(import.meta.url), resolve(process.argv[1])) === "")
) {
	process.exitCode = await runCli(process.argv.slice(2));
}

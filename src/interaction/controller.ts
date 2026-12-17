import { randomUUID } from "node:crypto";
import { relative } from "node:path";
import type { AgentLoop, AgentRunInput } from "../agent/agent-loop.ts";
import { DEEPSEEK_MODELS, effectiveEffort, type ModelPreferences, type ResolvedConfig } from "../config/defaults.ts";
import type { DefaultContextManager } from "../context/manager.ts";
import type { Workspace } from "../platform/workspace.ts";
import type { JsonlStore } from "../session/jsonl-store.ts";
import { findContinuation } from "../session/recovery.ts";
import type { SessionManager } from "../session/session-manager.ts";
import type { ContextResult, HistorySnapshot } from "../shared/context.ts";
import type { Message, TokenUsage } from "../shared/messages.ts";
import type { RunResult, SteerMessage } from "../shared/runs.ts";
import type { SessionRecovery } from "../shared/sessions.ts";
import type { ToolRegistry } from "../tool-runtime/registry.ts";
import { COMMAND_HELP, EFFORT_CHOICES, exitCode, verifyContinuation } from "./commands.ts";
import { buildTranscript, type Transcript } from "./transcript.ts";

export type SessionList = Awaited<ReturnType<JsonlStore["listSessions"]>>;
export type ModelOptions = ModelPreferences & NonNullable<AgentRunInput["modelOptions"]>;
export type ModelSelectionKind = "model" | "effort";

/** 控制层返回给界面的结构化信息。界面自行决定如何排版、聚焦和展示。 */
export type InteractionOutput =
	| { readonly kind: "notice"; readonly text: string }
	| { readonly kind: "help"; readonly commands: typeof COMMAND_HELP }
	| { readonly kind: "session_menu"; readonly sessions: SessionList; readonly atStartup: boolean }
	| {
			readonly kind: "option_menu";
			readonly menu: ModelSelectionKind;
			readonly choices: readonly string[];
			readonly current: string;
	  }
	| {
			readonly kind: "session_opened";
			readonly sessionId: string;
			readonly recovery: SessionRecovery;
			readonly transcript: Transcript | null;
	  }
	| { readonly kind: "session_created"; readonly sessionId: string }
	| {
			readonly kind: "context";
			readonly usage: TokenUsage | null;
			readonly estimatedInputTokens: number;
			readonly inputBudgetTokens: number;
	  }
	| { readonly kind: "user_input"; readonly text: string }
	| { readonly kind: "run_started"; readonly prompt: string; readonly steers: readonly SteerMessage[] }
	| { readonly kind: "steer_received"; readonly steerId: string; readonly content: string }
	| { readonly kind: "run_stopping"; readonly requested: boolean }
	| { readonly kind: "drafts_changed"; readonly texts: readonly string[] }
	| { readonly kind: "run_finished"; readonly result: RunResult }
	| { readonly kind: "drafts_pending"; readonly count: number }
	| { readonly kind: "error"; readonly error: unknown }
	/** 当前没有运行或菜单，可以接收下一条输入。 */
	| { readonly kind: "ready"; readonly thinkingEnabled: boolean }
	/** 用户要求退出，界面应停止采集输入。 */
	| { readonly kind: "exit" };

export type Budget = Pick<ContextResult, "estimatedInputTokens" | "inputBudgetTokens">;

export interface InteractionUi {
	show(output: InteractionOutput): void;
	showBudget?(options: ModelOptions, budget: Budget): void;
}

type Draft = SteerMessage & { readonly runId: string | null };
type Selection =
	| { readonly kind: "session"; readonly sessions: SessionList; readonly atStartup: boolean }
	| { readonly kind: ModelSelectionKind };

export interface InteractionDeps {
	readonly ui: InteractionUi;
	readonly loop: Pick<AgentLoop, "run" | "getRunState" | "cancel" | "steer">;
	readonly store: JsonlStore;
	readonly history: SessionManager;
	readonly context: DefaultContextManager;
	readonly registry: ToolRegistry;
	readonly workspace: Workspace;
	readonly workspaceRoot: string;
	readonly systemMessage: Message;
	readonly modelTools: Parameters<DefaultContextManager["inspect"]>[1]["tools"];
	readonly modelOptions: ModelOptions;
	/** 校验模型设置能否放进上下文预算，不合法时抛出错误。 */
	readonly validateModelOptions: (options: ModelOptions) => Promise<Budget>;
	readonly savePreferences: (changes: Partial<ModelPreferences>) => Promise<void>;
	readonly preferenceOverrides: ResolvedConfig["preferenceOverrides"];
	readonly sessionId: string;
}

function pickOption<T extends string>(choices: readonly T[], input: string): T | undefined {
	return /^\d+$/.test(input) ? choices[Number(input) - 1] : choices.find((choice) => choice === input);
}

/**
 * 逐行 CLI 与 TUI 共用的交互控制层（ADR-0001）。
 * 它按提交顺序处理命令、菜单选择、补充、取消和退出，保证同一会话至多一次活动运行，
 * 不读写终端，只通过 InteractionUi 返回结构化结果。
 */
export class InteractionController {
	private readonly deps: InteractionDeps;
	private readonly drafts = new Map<string, Draft[]>();
	private currentSessionId: string;
	private modelOptions: ModelOptions;
	private active: Promise<void> | null = null;
	private finishingRunId: string | null = null;
	private readonly sending = new Set<Draft>();
	private selection: Selection | null = null;
	private quitting = false;
	private status = 0;
	private queue: Promise<void> = Promise.resolve();

	constructor(deps: InteractionDeps) {
		this.deps = deps;
		this.currentSessionId = deps.sessionId;
		this.modelOptions = deps.modelOptions;
	}

	get sessionId(): string {
		return this.currentSessionId;
	}

	get running(): boolean {
		return this.active !== null;
	}

	private show(output: InteractionOutput) {
		this.deps.ui.show(output);
	}

	private notice(text: string) {
		this.show({ kind: "notice", text });
	}

	private ready() {
		if (!this.quitting && !this.active && !this.selection) {
			this.showDrafts();
			this.show({ kind: "ready", thinkingEnabled: this.modelOptions.thinking !== "disabled" });
		}
	}

	private showDrafts() {
		const drafts = this.drafts.get(this.currentSessionId) ?? [];
		this.show({
			kind: "drafts_changed",
			texts: drafts.filter((draft) => !this.sending.has(draft)).map((draft) => draft.content),
		});
	}

	async openSession(id: string, { showHistory }: { showHistory: boolean }) {
		const { store, history, workspaceRoot } = this.deps;
		const root = await store.readWorkspaceRoot(id);
		if (relative(workspaceRoot, root) !== "") {
			throw Object.assign(new Error("指定的会话属于另一个工作区"), { code: "config_error" });
		}
		const recovery = await history.recover(id);
		const view = showHistory ? await history.readSession(id) : null;
		const transcript = view && (await buildTranscript(view.entries));
		if (view && this.deps.ui.showBudget) this.deps.ui.showBudget(this.modelOptions, this.inspect(view.snapshot));
		const task = view && findContinuation(view.entries, recovery);
		const continued = new Set(
			view?.entries.flatMap((entry) =>
				entry.type === "run_start" && entry.payload.continuedFromRunId ? [entry.payload.continuedFromRunId] : [],
			),
		);
		const hints = [...recovery.hints];
		if (task) {
			const { result, prompt } = task;
			const reason = result ? result.stopReason + (result.error ? `，${result.error.message}` : "") : "缺少结束记录";
			hints.push(`任务中断（${reason}），输入 /continue 续接：${prompt}`);
		}
		this.show({
			kind: "session_opened",
			sessionId: id,
			transcript,
			recovery: {
				...recovery,
				hints,
				interruptedRunIds: recovery.interruptedRunIds.filter((id) => !continued.has(id)),
			},
		});
	}

	async createSession(id: string) {
		const now = new Date().toISOString();
		await this.deps.store.create({
			schemaVersion: 1,
			sessionId: id,
			workspaceRoot: this.deps.workspaceRoot,
			createdAt: now,
			updatedAt: now,
		});
		this.deps.ui.showBudget?.(
			this.modelOptions,
			this.inspect({ sessionId: id, historyVersion: 0, messages: [], checkpoint: null }),
		);
		this.show({ kind: "session_created", sessionId: id });
	}

	/** 启动时选择会话，已打开或新建会话则直接就绪。 */
	startInteraction(sessions: SessionList) {
		if (sessions.length) this.showSessionSelection(sessions, true);
		else this.ready();
	}

	/** 取消当前运行。 */
	cancel() {
		const { loop } = this.deps;
		const state = loop.getRunState(this.currentSessionId);
		if (!state && !this.active) this.notice("当前没有运行中的任务");
		else this.show({ kind: "run_stopping", requested: !!state && loop.cancel(this.currentSessionId, state.runId) });
	}

	/** 中断和普通输入按同一顺序处理，避免取消越过刚收到的补充。 */
	interrupt(idle: "exit" | "stay" = "exit") {
		const wasRunning = this.running;
		this.queue = this.queue.then(() => {
			if (this.active) this.cancel();
			else if (!wasRunning && idle === "exit") this.requestExit();
		});
	}

	requestExit() {
		if (this.quitting) return;
		this.quitting = true;
		if (this.active) this.cancel();
		this.show({ kind: "exit" });
	}

	/** 按提交顺序处理一条输入。界面应对每行输入调用一次。 */
	submit(line: string): Promise<void> {
		this.queue = this.queue
			.then(() => this.handle(line))
			.catch((error) => {
				this.show({ kind: "error", error });
				this.ready();
			});
		return this.queue;
	}

	/** 等待已提交的输入和活动运行处理完毕，返回退出码。 */
	async settle(): Promise<number> {
		await this.queue;
		await this.active;
		return this.status;
	}

	private showSessionSelection(sessions: SessionList, atStartup: boolean) {
		this.selection = { kind: "session", sessions, atStartup };
		this.show({ kind: "session_menu", sessions, atStartup });
	}

	private showModelSelection(menu: ModelSelectionKind) {
		this.selection = { kind: menu };
		this.show({
			kind: "option_menu",
			menu,
			choices: menu === "model" ? DEEPSEEK_MODELS : EFFORT_CHOICES,
			current: menu === "model" ? this.modelOptions.model : effectiveEffort(this.modelOptions),
		});
	}

	private async applyModelSelection(kind: ModelSelectionKind, value: string): Promise<boolean> {
		let changes: Partial<ModelPreferences>;
		let notice: string;
		if (kind === "model") {
			const model = pickOption(DEEPSEEK_MODELS, value);
			if (!model) return false;
			changes = { model };
			notice = `模型已设为 ${model}`;
		} else {
			const effort = pickOption(EFFORT_CHOICES, value);
			if (!effort) return false;
			changes =
				effort === "off"
					? { thinking: "disabled", reasoningEffort: this.modelOptions.reasoningEffort }
					: { thinking: "enabled", reasoningEffort: effort };
			notice = effort === "off" ? "已关闭思考" : `推理强度已设为 ${effort}`;
		}
		const next = { ...this.modelOptions, ...changes };
		await this.deps.validateModelOptions(next);
		// 启动时生效的环境值可能与新保存的思考开关组合成超预算请求。
		let restart = next;
		const overrides: string[] = [];
		for (const { field, source } of this.deps.preferenceOverrides) {
			const value = this.deps.modelOptions[field];
			if (next[field] === value) continue;
			restart = { ...restart, [field]: value };
			if (field in changes) overrides.push(`${source}=${value}`);
		}
		if (overrides.length) {
			try {
				await this.deps.validateModelOptions(restart);
			} catch (error) {
				const reason = error instanceof Error ? error.message : String(error);
				throw new Error(`切换未生效，重启后受 ${overrides.join("、")} 覆盖。${reason}`);
			}
		}
		if (this.deps.ui.showBudget) {
			const snapshot = await this.deps.history.readSnapshot(this.currentSessionId);
			this.deps.ui.showBudget(next, this.inspect(snapshot, next));
		}
		this.modelOptions = next;
		this.notice(notice);
		try {
			await this.deps.savePreferences(changes);
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			this.notice(`偏好保存失败，仅本进程生效。${reason}`);
			return true;
		}
		if (overrides.length) this.notice(`重启后将由${overrides.join("、")} 覆盖此偏好`);
		return true;
	}

	private async run(prompt: string, continuation?: AgentRunInput["continuation"]): Promise<RunResult> {
		this.show({ kind: "run_started", prompt, steers: continuation?.steers ?? [] });
		const result = await this.deps.loop.run({
			sessionId: this.currentSessionId,
			workspaceRoot: this.deps.workspaceRoot,
			prompt,
			modelOptions: this.modelOptions,
			...(continuation ? { continuation } : {}),
		});
		this.finishingRunId = result.runId;
		this.show({ kind: "run_finished", result });
		return result;
	}

	private startRun(text: string, continuation?: AgentRunInput["continuation"], carriedDrafts: readonly Draft[] = []) {
		const id = this.currentSessionId;
		const { store } = this.deps;
		const resent = !continuation ? this.drafts.get(id)?.find((draft) => draft.content === text) : undefined;
		if (resent) this.sending.add(resent);
		for (const draft of carriedDrafts) this.sending.add(draft);
		this.showDrafts();
		this.active = this.run(text, continuation)
			.then(async (result: RunResult) => {
				if (this.sending.size) {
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
					this.drafts.set(
						id,
						(this.drafts.get(id) ?? []).filter((steer) => !this.sending.has(steer) || !stored.has(steer.steerId)),
					);
				}
				if (this.quitting && result.stopReason !== "cancelled") this.status = exitCode(result);
			})
			.catch((error) => {
				this.status = 1;
				this.show({ kind: "error", error });
			})
			.finally(() => {
				this.sending.clear();
				this.finishingRunId = null;
				this.active = null;
				const remaining = this.drafts.get(id) ?? [];
				if (remaining.length && !this.quitting) this.show({ kind: "drafts_pending", count: remaining.length });
				this.ready();
			});
	}

	private async handleSelection(selection: Selection, text: string) {
		if (selection.kind !== "session") {
			this.selection = null;
			if (!text || text === "/cancel") this.notice("已取消选择");
			else if (!(await this.applyModelSelection(selection.kind, text))) {
				this.selection = selection;
				this.notice("无效的选项，请输入编号或名称，输入 /cancel 取消");
				return;
			}
			this.ready();
			return;
		}
		const { sessions, atStartup } = selection;
		if (atStartup && text === "/cancel") {
			this.requestExit();
			return;
		}
		if (!atStartup && (!text || text === "/cancel")) {
			this.selection = null;
			this.notice("已取消选择会话");
			this.ready();
			return;
		}
		const chosen = /^\d+$/.test(text) ? sessions[Number(text) - 1] : sessions.find((item) => item.sessionId === text);
		if (!chosen && !(atStartup && text === "0")) {
			this.notice(
				atStartup ? "无效的会话选择。请输入会话编号或 ID，或者输入 0 新建" : "请输入会话编号或 ID，回车可取消",
			);
			return;
		}
		try {
			if (chosen) {
				await this.openSession(chosen.sessionId, { showHistory: true });
				this.currentSessionId = chosen.sessionId;
			} else {
				await this.createSession(this.currentSessionId);
			}
		} catch (error) {
			this.show({ kind: "error", error });
			if (atStartup) {
				this.notice("请选择其他会话，输入 0 新建，或输入 /cancel 退出");
				return;
			}
		}
		this.selection = null;
		this.ready();
	}

	private inspect(snapshot: HistorySnapshot, options = this.modelOptions): Budget {
		const { context, systemMessage, modelTools } = this.deps;
		return context.inspect(
			{ ...snapshot, messages: [systemMessage, ...snapshot.messages] },
			{ ...options, tools: modelTools },
			new AbortController().signal,
		);
	}

	private async handleContext() {
		const { usage, snapshot } = await this.deps.history.readContextStatus(this.currentSessionId);
		if (this.quitting) return;
		const budget = this.inspect(snapshot);
		this.deps.ui.showBudget?.(this.modelOptions, budget);
		this.show({ kind: "context", usage, ...budget });
		this.ready();
	}

	private async handleContinue() {
		const { history, workspace, registry, workspaceRoot } = this.deps;
		const sessionId = this.currentSessionId;
		const task = await history.findContinuation(sessionId);
		if (this.quitting) return;
		if (!task) {
			this.notice("当前会话没有待续接任务");
			this.ready();
			return;
		}
		const queuedIds = new Set(task.steers.map((steer) => steer.steerId));
		const carriedDrafts = (this.drafts.get(sessionId) ?? []).filter(
			(steer) => steer.runId && task.runIds.includes(steer.runId) && !queuedIds.has(steer.steerId),
		);
		this.notice(`继续任务 ${task.prompt}`);
		this.startRun(
			`继续上次任务：\n${task.prompt}`,
			{
				fromRunId: task.runId,
				steers: [...task.steers, ...carriedDrafts],
				verify: verifyContinuation(task.checks, workspace, registry, { sessionId, workspaceRoot }),
			},
			carriedDrafts,
		);
	}

	private async handle(line: string) {
		if (this.quitting) return;
		const text = line.trim();
		if (text === "/exit") {
			this.requestExit();
			return;
		}
		if (text === "/help") {
			this.show({ kind: "help", commands: COMMAND_HELP });
			this.ready();
			return;
		}
		if (this.selection) {
			await this.handleSelection(this.selection, text);
			return;
		}
		if (text === "/cancel") {
			this.cancel();
			this.ready();
			return;
		}
		const modelCommand = /^\/(model|effort)(?:\s+(.+))?$/.exec(text);
		const setting = modelCommand?.[1];
		if (setting === "model" || setting === "effort") {
			if (this.active) {
				this.notice("请等待当前任务结束");
				return;
			}
			const value = modelCommand?.[2];
			if (!value) this.showModelSelection(setting);
			else {
				if (!(await this.applyModelSelection(setting, value))) this.notice(`无效的选项，输入 /${setting} 查看选项`);
				this.ready();
			}
			return;
		}
		if (text === "/resume" || text === "/continue" || text === "/context") {
			if (this.active) {
				this.notice("请等待当前任务结束");
				return;
			}
			if (text === "/context") return this.handleContext();
			if (text === "/resume") {
				const sessions = await this.deps.store.listSessions(this.deps.workspaceRoot);
				if (!sessions.length) {
					this.notice("当前工作区没有历史会话");
					this.ready();
					return;
				}
				this.showSessionSelection(sessions, false);
				return;
			}
			return this.handleContinue();
		}
		if (/^\/[a-z]+$/.test(text)) {
			this.notice(`未知命令 ${text}，输入 /help 查看用法`);
			this.ready();
			return;
		}
		if (!text) {
			this.ready();
			return;
		}
		this.show({ kind: "user_input", text: line });
		if (!this.active) {
			this.startRun(line);
			return;
		}
		const sessionId = this.currentSessionId;
		const state = this.deps.loop.getRunState(sessionId);
		const receipt = state && this.deps.loop.steer(sessionId, state.runId, line);
		if (receipt?.accepted) {
			this.show({ kind: "steer_received", steerId: receipt.steerId, content: line });
			return;
		}
		const pending = this.drafts.get(sessionId) ?? [];
		pending.push({
			steerId: randomUUID(),
			content: line,
			receivedAt: new Date().toISOString(),
			runId: state?.runId ?? this.finishingRunId,
		});
		this.drafts.set(sessionId, pending);
		this.showDrafts();
		this.notice("输入未提交，已保留为草稿");
	}
}

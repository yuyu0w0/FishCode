import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
	getKeybindings,
	getTerminalColorMode,
	isKeyRelease,
	matchesKey,
	styleText,
	type Terminal,
	Text,
	truncateToWidth,
} from "@earendil-works/pi-tui";
import manifest from "../../package.json" with { type: "json" };
import { effectiveEffort } from "../config/defaults.ts";
import type { InteractionController, InteractionUi } from "../interaction/controller.ts";
import type { TaskNotice } from "../interaction/transcript.ts";
import type { EventSink } from "../shared/events.ts";
import { Conversation } from "./assistant-reply.ts";
import { createLineUi } from "./line-ui.ts";
import { MainScreen } from "./main-screen.ts";
import { pathCompletion } from "./path-completion.ts";
import { PromptEditor } from "./prompt-editor.ts";
import { CliRenderer, errorMessage, formatBudget, formatRunUsage, formatTasks } from "./render.ts";

const DEFAULT_APP_KEYBINDINGS = { toggleThinking: "ctrl+t", toggleTools: "ctrl+o", exitEmpty: "ctrl+d" } as const;

export async function startTui(
	terminal: Terminal,
	workspaceRoot: string,
	redact: (text: string) => string,
	secret: string,
) {
	let branch = "";
	try {
		const { stdout } = await promisify(execFile)(
			"git",
			["-C", workspaceRoot, "symbolic-ref", "--quiet", "--short", "HEAD"],
			{
				windowsHide: true,
				timeout: 1500,
			},
		);
		branch = stdout.trim();
	} catch {
		// 普通目录、分离的 HEAD 或不允许启动 Git 时省略分支。
	}
	const screen = new MainScreen(terminal, true);
	const conversation = new Conversation(secret, redact);
	const status = new Text("正在启动", 0, 0);
	const footer = new Text("", 0, 0);
	let modelLabel = "";
	let inputBudget = 0;
	let estimated = 0;
	let usage = "";
	function renderFooter() {
		if (!inputBudget) return;
		footer.setText(redact([modelLabel, formatBudget(estimated, inputBudget), usage].filter(Boolean).join(" · ")));
		screen.requestRender();
	}
	const pending = new Map<string, string>();
	let unfinished: TaskNotice[] = [];
	let activePrompt = "";
	const waiting = new Text("", 0, 0);
	const drafts = new Text("", 0, 0);
	const editor = new PromptEditor(screen, redact, await pathCompletion(workspaceRoot, redact));
	let close = () => {};
	const closed = new Promise<void>((resolve) => {
		close = resolve;
	});
	const title = styleText(`FishCode v${manifest.version}`, { bold: true }, getTerminalColorMode());
	screen.addChild(
		new Text(`${title}${branch ? ` · ${redact(branch)}` : ""}\n工作区  ${redact(workspaceRoot)}\n`, 0, 0),
	);
	screen.addChild(conversation);
	screen.addChild(waiting);
	screen.addChild(drafts);
	let options: { title: string; choices: readonly string[]; first: number } | undefined;
	let selected = 0;
	screen.addChild({ render: renderStatus, invalidate: () => status.invalidate() });
	screen.addChild({
		render: (width) => editor.render(width, terminal.rows - footer.render(width).length),
		invalidate: () => editor.invalidate(),
	});
	screen.addChild(footer);
	// 首帧同步绘制，确保写入失败发生在创建会话和接收输入之前。
	try {
		screen.start();
		screen.renderNow();
		screen.onFailure = close;
	} catch (error) {
		screen.stop({ preserveScreen: true });
		throw error;
	}

	function line(text: string) {
		conversation.addChild(new Text(redact(text.trimEnd()), 0, 0));
		screen.requestRender();
	}
	function report(error: unknown) {
		line(errorMessage(error));
	}
	function renderStatus(width: number) {
		if (!options) return status.render(width);
		const { title, choices, first } = options;
		const count = Math.max(1, Math.min(12, terminal.rows - 8 - footer.render(width).length));
		const start = Math.max(0, Math.min(selected - Math.floor(count / 2), choices.length - count));
		const rows = choices.slice(start, start + count).map((value, offset) => {
			const index = start + offset;
			return `${selected === index ? "›" : " "} ${index + first}. ${redact(value).replace(/\s+/gu, " ")}`;
		});
		if (choices.length > count) rows.push(`${selected + 1} / ${choices.length}`);
		return [`等待选择 · ${title}`, ...rows, "↑↓ 选择 · Enter 确认 · Esc 取消"].map((row) =>
			truncateToWidth(redact(row), width),
		);
	}
	function refreshPending() {
		waiting.setText(
			[
				...formatTasks(unfinished).map(redact),
				...Array.from(pending.values(), (text) => `待应用：${redact(text)}`),
			].join("\n"),
		);
		screen.requestRender();
	}
	function ready() {
		options = undefined;
		status.setText("空闲 · /help 帮助 · /exit 退出");
		screen.requestRender();
	}
	const renderer = new CliRenderer(line, secret);
	const notices = createLineUi({ renderer, prompt: ready, report, close });
	const ui: InteractionUi = {
		showBudget(options, budget) {
			modelLabel = `${options.model} · 思考 ${effectiveEffort(options)}`;
			inputBudget = budget.inputBudgetTokens;
			estimated = budget.estimatedInputTokens;
			renderFooter();
		},
		show(output) {
			if (output.kind === "user_input") {
				editor.remember(output.text);
				return;
			}
			if (output.kind === "ready") conversation.setThinkingEnabled(output.thinkingEnabled);
			if (output.kind === "run_stopping") {
				status.setText("正在收尾 · 等待工具清理与会话保存");
				screen.requestRender();
				return;
			}
			if (output.kind === "drafts_changed") {
				const lines = output.texts.map((text) => `未提交草稿：${redact(text)}`);
				if (lines.length) lines.push("任务结束后按 ↑ 调回重发，或用 /continue 续接对应任务");
				drafts.setText(lines.join("\n"));
				screen.requestRender();
				return;
			}
			if (output.kind === "drafts_pending") return;
			if (output.kind === "run_started") {
				usage = "本次用量待返回";
				renderFooter();
				pending.clear();
				activePrompt = unfinished.find((task) => task.runId === output.fromRunId)?.prompt ?? output.prompt;
				unfinished = unfinished.filter((task) => task.runId !== output.fromRunId);
				for (const steer of output.steers) pending.set(steer.steerId, steer.content);
				refreshPending();
				status.setText("运行中 · /cancel 取消");
				line(`你：${output.prompt}`);
				return;
			}
			if (output.kind === "steer_received") {
				pending.set(output.steerId, output.content);
				refreshPending();
				return;
			}
			if (output.kind === "run_finished") {
				usage = formatRunUsage(output.result);
				renderFooter();
				pending.clear();
				const { runId, stopReason, unappliedSteers } = output.result;
				if (stopReason !== "persistence_error" && (stopReason !== "model_stop" || unappliedSteers.length)) {
					unfinished.unshift({ runId, reason: stopReason, prompt: activePrompt, steers: unappliedSteers });
				}
				refreshPending();
			}
			if (output.kind === "session_opened" || output.kind === "session_created") {
				usage = "";
				renderFooter();
				conversation.open(output.sessionId);
				pending.clear();
				unfinished = output.kind === "session_opened" ? [...(output.transcript?.tasks ?? [])] : [];
				activePrompt = "";
				refreshPending();
				editor.open(output.sessionId, output.kind === "session_opened" ? output.transcript?.inputs : []);
			}
			if (output.kind === "session_opened") {
				notices.show({ ...output, transcript: null, recovery: { ...output.recovery, unappliedSteers: [] } });
				if (output.transcript) conversation.transcript(output.transcript.recent);
				return;
			}
			if (output.kind === "option_menu") {
				options = {
					title: output.menu === "model" ? "选择模型" : "选择推理强度，off 关闭思考",
					choices: output.choices.map((value) => (value === output.current ? `${value}（当前）` : value)),
					first: 1,
				};
				selected = output.choices.indexOf(output.current);
				screen.requestRender();
				return;
			}
			if (output.kind === "session_menu") {
				const choices = output.sessions.map(
					(item) => `${item.sessionId}  ${item.lastRecordedAt}  ${item.preview || "空会话"}`,
				);
				if (output.atStartup) choices.unshift("新建会话");
				options = { title: "输入会话编号或 ID", choices, first: output.atStartup ? 0 : 1 };
				selected = output.atStartup ? 1 : 0;
				screen.requestRender();
				return;
			}
			notices.show(output);
		},
	};
	const events: EventSink = {
		async publish(event) {
			// 先按会话和运行过滤，迟到的用量与压缩事件也不能改写新会话的状态栏。
			if (conversation.accept(event)) return screen.requestRender();
			if (event.type === "context_update") {
				estimated += event.payload.tokenDelta;
				if (event.payload.totals) usage = formatRunUsage(event.payload.totals);
				renderFooter();
				return;
			}
			if (event.type === "compaction_end") {
				const { checkpointId, estimatedInputTokensAfter } = event.payload;
				// 预览成功但检查点写入失败时，原上下文仍然有效。
				if (checkpointId && estimatedInputTokensAfter !== null) {
					estimated = estimatedInputTokensAfter;
					renderFooter();
				}
			}
			if (event.type === "steer_applied") {
				const { steerId } = event.payload;
				const text = pending.get(steerId);
				if (text !== undefined) {
					pending.delete(steerId);
					line(`你：${text}`);
					refreshPending();
				}
			} else if (event.type !== "steer_queued") await renderer.publish(event);
		},
	};
	return {
		ui,
		events,
		report,
		async read(controller: InteractionController) {
			let choosing = false;
			editor.onSubmit = (value) => {
				if (!options) return void controller.submit(value);
				choosing = true;
				void controller.submit(value).finally(() => {
					choosing = false;
				});
			};
			editor.onEscape = () => {
				if (options) editor.onSubmit?.("/cancel");
			};
			let cleared = false;
			screen.addInputListener((data) => {
				if (isKeyRelease(data) || editor.pasting) return;
				const keys = getKeybindings();
				const interrupt = keys.matches(data, "tui.input.copy");
				if (!interrupt) cleared = false;
				if (options && editor.empty) {
					// 菜单异步校验、保存期间的重复确认不能成为下一条任务。
					if (choosing && keys.matches(data, "tui.select.confirm")) return { consume: true };
					const count = options.choices.length;
					const up = keys.matches(data, "tui.select.up");
					if (up || keys.matches(data, "tui.select.down")) {
						selected = (selected + (up ? -1 : 1) + count) % count;
						screen.requestRender();
						return { consume: true };
					}
					if (keys.matches(data, "tui.select.confirm")) {
						editor.onSubmit?.(String(selected + options.first));
						return { consume: true };
					}
				}
				if (matchesKey(data, DEFAULT_APP_KEYBINDINGS.toggleTools)) {
					conversation.toggleTools();
					screen.requestRender();
					return { consume: true };
				}
				if (matchesKey(data, DEFAULT_APP_KEYBINDINGS.toggleThinking)) {
					conversation.toggleThinking();
					screen.requestRender();
					return { consume: true };
				}
				if (editor.empty && matchesKey(data, DEFAULT_APP_KEYBINDINGS.exitEmpty)) {
					void controller.submit("/exit");
					return { consume: true };
				}
				if (!interrupt) return;
				controller.interrupt(cleared ? "exit" : "stay");
				if (!controller.running && !cleared) {
					editor.clear();
					cleared = true;
					screen.requestRender();
				}
				return { consume: true };
			});
			screen.setFocus(editor);
			await closed;
			if (screen.failure) controller.requestExit();
		},
		stop() {
			screen.renderNow();
			screen.stop();
			return screen.failure;
		},
	};
}

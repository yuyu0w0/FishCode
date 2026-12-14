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
	TuiMainScreen,
} from "@earendil-works/pi-tui";
import manifest from "../../package.json" with { type: "json" };
import type { InteractionController, InteractionUi } from "../interaction/controller.ts";
import type { EventSink } from "../shared/events.ts";
import { Conversation } from "./assistant-reply.ts";
import { createLineUi } from "./line-ui.ts";
import { pathCompletion } from "./path-completion.ts";
import { PromptEditor } from "./prompt-editor.ts";
import { CliRenderer, errorMessage } from "./render.ts";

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
	const screen = new TuiMainScreen(terminal, true);
	const conversation = new Conversation(secret, redact);
	const status = new Text("正在启动", 0, 0);
	const pending = new Map<string, string>();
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
	screen.addChild(status);
	screen.addChild(waiting);
	screen.addChild(drafts);
	screen.addChild(editor);
	// 首帧同步绘制，确保写入失败发生在创建会话和接收输入之前。
	try {
		screen.start();
		screen.renderNow();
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
	let selecting = false;
	function refreshPending() {
		waiting.setText(Array.from(pending.values(), (text) => `待应用：${redact(text)}`).join("\n"));
		screen.requestRender();
	}
	function ready() {
		selecting = false;
		status.setText("空闲 · /help 帮助 · /exit 退出");
		screen.requestRender();
	}
	const renderer = new CliRenderer(line, secret);
	const notices = createLineUi({ renderer, prompt: ready, report, close });
	const ui: InteractionUi = {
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
				pending.clear();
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
				pending.clear();
				refreshPending();
			}
			if (output.kind === "session_opened" || output.kind === "session_created") {
				conversation.open(output.sessionId);
				editor.open(output.sessionId);
			}
			if (output.kind === "session_opened") {
				notices.show({ ...output, messages: null });
				if (output.messages) conversation.transcript(output.messages);
				return;
			}
			if (output.kind === "session_menu" || output.kind === "option_menu") {
				selecting = true;
				status.setText("等待选择");
			}
			notices.show(output);
		},
	};
	const events: EventSink = {
		async publish(event) {
			if (conversation.accept(event)) screen.requestRender();
			else if (event.type === "steer_applied") {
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
		read(controller: InteractionController) {
			editor.onSubmit = (value) => {
				void controller.submit(value);
			};
			editor.onEscape = () => {
				if (selecting) void controller.submit("/cancel");
			};
			let cleared = false;
			screen.addInputListener((data) => {
				if (isKeyRelease(data) || editor.pasting) return;
				const interrupt = getKeybindings().matches(data, "tui.input.copy");
				if (!interrupt) cleared = false;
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
			return closed;
		},
		stop() {
			try {
				screen.renderNow();
			} finally {
				screen.stop();
			}
		},
	};
}

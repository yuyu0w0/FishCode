import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
	getKeybindings,
	getTerminalColorMode,
	Input,
	isKeyRelease,
	matchesKey,
	styleText,
	type Terminal,
	Text,
	TuiMainScreen,
	truncateToWidth,
} from "@earendil-works/pi-tui";
import manifest from "../../package.json" with { type: "json" };
import type { InteractionController, InteractionUi } from "../interaction/controller.ts";
import type { EventSink } from "../shared/events.ts";
import { Conversation } from "./assistant-reply.ts";
import { createLineUi } from "./line-ui.ts";
import { CliRenderer, errorMessage } from "./render.ts";

const DEFAULT_APP_KEYBINDINGS = { toggleThinking: "ctrl+t" } as const;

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
	// 粘贴内容可能包含控制序列。先处理完整输入，避免光标或横向滚动拆开密钥。
	class PromptInput extends Input {
		override render(width: number) {
			const value = this.getValue();
			const safe = redact(value);
			return safe === value ? super.render(width) : [truncateToWidth(`› ${safe}`, width)];
		}
	}
	const editor = new PromptInput({ prompt: "› " });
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
	function ready() {
		selecting = false;
		status.setText("空闲 · /help 帮助 · /exit 退出");
		screen.requestRender();
	}
	const renderer = new CliRenderer(line, secret);
	const notices = createLineUi({ renderer, prompt: ready, report, close });
	const ui: InteractionUi = {
		show(output) {
			if (output.kind === "ready") conversation.thinking.enabled = output.thinkingEnabled;
			if (output.kind === "run_started") {
				status.setText("运行中 · /cancel 取消");
				line(`你：${output.prompt}`);
				return;
			}
			if (output.kind === "session_opened" || output.kind === "session_created") conversation.open(output.sessionId);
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
			conversation.accept(event);
			if (event.type === "model_delta" || event.type === "model_end" || event.type === "turn_end")
				screen.requestRender();
			else await renderer.publish(event);
		},
	};
	return {
		ui,
		events,
		report,
		read(controller: InteractionController) {
			editor.onSubmit = (value) => {
				editor.setValue("");
				void controller.submit(value);
			};
			editor.onEscape = () => {
				if (selecting) void controller.submit("/cancel");
			};
			screen.addInputListener((data) => {
				if (isKeyRelease(data)) return;
				if (matchesKey(data, DEFAULT_APP_KEYBINDINGS.toggleThinking)) {
					const { thinking } = conversation;
					if (thinking.enabled) thinking.expanded = !thinking.expanded;
					screen.requestRender();
					return { consume: true };
				}
				if (!getKeybindings().matches(data, "tui.input.copy")) return;
				controller.interrupt();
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

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
	Container,
	getTerminalColorMode,
	Input,
	styleText,
	type Terminal,
	Text,
	TuiMainScreen,
	truncateToWidth,
} from "@earendil-works/pi-tui";
import manifest from "../../package.json" with { type: "json" };
import type { InteractionController, InteractionUi } from "../interaction/controller.ts";
import type { EventSink } from "../shared/events.ts";
import { createLineUi } from "./line-ui.ts";
import { CliRenderer } from "./render.ts";

export async function startTui(terminal: Terminal, workspaceRoot: string, redact: (text: string) => string) {
	const branch = await promisify(execFile)("git", ["-C", workspaceRoot, "symbolic-ref", "--quiet", "--short", "HEAD"], {
		windowsHide: true,
		timeout: 1500,
	}).then(
		({ stdout }) => stdout.trim(),
		() => "",
	);
	const screen = new TuiMainScreen(terminal, true);
	const conversation = new Container();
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
		line(error instanceof Error ? error.message : String(error));
	}
	function ready() {
		status.setText("空闲 · /help 帮助 · /exit 退出");
		screen.requestRender();
	}
	const renderer = new CliRenderer(line);
	const notices = createLineUi({ renderer, prompt: ready, report, close });
	const ui: InteractionUi = {
		show(output) {
			if (output.kind === "run_started") {
				status.setText("运行中 · /cancel 取消");
				line(`你：${output.prompt}`);
				return;
			}
			if (output.kind === "session_opened" || output.kind === "session_created") conversation.clear();
			if (output.kind === "session_menu" || output.kind === "option_menu") status.setText("等待选择");
			notices.show(output);
		},
	};
	let reply: Text | undefined;
	let content = "";
	const events: EventSink = {
		async publish(event) {
			if (event.type === "turn_start") {
				reply = undefined;
				content = "";
			}
			if (event.type === "turn_end" && !content && event.payload.content) line(`FishCode：${event.payload.content}`);
			if (event.type !== "model_delta") return renderer.publish(event);
			if (event.payload.channel !== "content") return;
			if (!reply) {
				reply = new Text("", 0, 0);
				conversation.addChild(reply);
			}
			content += event.payload.text;
			reply.setText(`FishCode：${redact(content)}`);
			screen.requestRender();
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
			editor.onEscape = () => controller.interrupt();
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

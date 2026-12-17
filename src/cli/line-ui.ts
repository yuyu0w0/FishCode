import type { InteractionOutput, InteractionUi } from "../interaction/controller.ts";
import { type CliRenderer, formatTasks } from "./render.ts";

interface LineUiHooks {
	readonly renderer: CliRenderer;
	/** 交互终端中显示输入提示符。 */
	readonly prompt: () => void;
	/** 报告错误（由入口负责隐藏密钥）。 */
	readonly report: (error: unknown) => void;
	/** 停止采集输入。 */
	readonly close: () => void;
}

/** 把共用控制层返回的结构化信息渲染为逐行文本。 */
export function createLineUi({ renderer, prompt, report, close }: LineUiHooks): InteractionUi {
	return {
		show(output: InteractionOutput) {
			switch (output.kind) {
				case "notice":
					renderer.line(output.text);
					break;
				case "help":
					renderer.line("FishCode 交互命令");
					for (const [usage, description] of output.commands) renderer.line(`${usage}  ${description}`);
					break;
				case "session_menu":
					if (output.atStartup) renderer.line("0. 新建会话");
					for (const [index, item] of output.sessions.entries())
						renderer.line(`${index + 1}. ${item.sessionId}  ${item.lastRecordedAt}  ${item.preview || "空会话"}`);
					renderer.line(
						output.atStartup ? "输入会话编号或 ID，输入 0 新建会话，/cancel 退出" : "输入会话编号或 ID，回车取消",
					);
					break;
				case "option_menu":
					renderer.line(output.menu === "model" ? "选择模型" : "选择推理强度，off 关闭思考");
					for (const [index, choice] of output.choices.entries())
						renderer.line(`${index + 1}. ${choice}${choice === output.current ? "（当前）" : ""}`);
					renderer.line("输入编号或名称，回车取消");
					break;
				case "session_opened":
					renderer.line(`已打开会话 ${output.sessionId}`);
					renderer.recovery(output.recovery);
					if (output.transcript) {
						renderer.transcript(output.transcript.recent);
						for (const line of formatTasks(output.transcript.tasks)) renderer.line(line);
					}
					break;
				case "session_created":
					renderer.line(`已创建会话 ${output.sessionId}`);
					break;
				case "context":
					if (output.usage) renderer.contextUsage(output.usage);
					else renderer.contextEstimate(output.estimatedInputTokens, output.inputBudgetTokens);
					renderer.contextRemaining(output.estimatedInputTokens, output.inputBudgetTokens);
					break;
				case "steer_received":
					renderer.line("补充已接收，等待当前任务应用");
					break;
				case "run_stopping":
					renderer.line(output.requested ? "正在取消任务，等待清理" : "任务正在清理");
					break;
				case "run_finished":
					renderer.finish(output.result);
					break;
				case "drafts_pending":
					renderer.line(`有 ${output.count} 条未提交草稿，可重发或在 /continue 时接上`);
					break;
				case "error":
					report(output.error);
					break;
				case "ready":
					prompt();
					break;
				case "exit":
					close();
					break;
			}
		},
	};
}

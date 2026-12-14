import { type Component, Text } from "@earendil-works/pi-tui";
import type { ToolResult } from "../shared/tools.ts";

const states = { success: "成功", error: "失败", cancelled: "已取消", not_started: "未启动", unknown: "结果未知" };
const effects = { none: "无副作用", applied: "副作用已发生", unknown: "副作用未知" };
const previewLines = 5;

function title(name: string, target?: string) {
	return name.charAt(0).toUpperCase() + name.slice(1) + (target ? ` ${target}` : "");
}

export class ToolCard implements Component {
	private readonly display: { expanded: boolean };
	private readonly redact: (text: string) => string;
	private readonly header = new Text("", 0, 0);
	private readonly body = new Text("", 0, 0);
	private target: string | undefined;
	private label = "";

	constructor(display: { expanded: boolean }, redact: (text: string) => string) {
		this.display = display;
		this.redact = redact;
	}

	start(name: string, target?: string) {
		this.target = target;
		this.label = title(name, target);
		this.header.setText(this.redact(`${this.label} · 执行中`));
	}

	missing() {
		this.header.setText(this.redact(`${this.label} · 结果未知 · 副作用未知`));
	}

	finish(result: ToolResult) {
		const { toolName, status, sideEffectStatus, details, content } = result;
		const path = typeof details?.path === "string" ? details.path : undefined;
		const parts = [title(toolName, path ?? this.target), states[status]];
		let body = content;
		if (status === "success" && details) {
			if (toolName === "read") {
				const { startLine, endLine } = details;
				if (typeof startLine === "number" && typeof endLine === "number") parts.push(`第 ${startLine}–${endLine} 行`);
				if (details.truncated) parts.push("输出已截断");
				if (path && content.startsWith(path)) body = content.slice(content.indexOf("\n") + 1);
			} else if (toolName === "write" && (details.operation === "create" || details.operation === "overwrite")) {
				const operation = details.operation === "create" ? "创建" : "覆盖";
				parts.push(typeof details.linesWritten === "number" ? `${operation} ${details.linesWritten} 行` : operation);
				body = "";
			} else if (toolName === "edit" && details.changed === true && typeof details.diff === "string") {
				body = details.diff;
			}
		}
		parts.push(effects[sideEffectStatus]);
		this.header.setText(this.redact(parts.join(" · ")));
		this.body.setText(this.redact(body.trimEnd()));
	}

	invalidate() {
		this.header.invalidate();
		this.body.invalidate();
	}

	render(width: number) {
		const lines = this.header.render(width);
		const body = this.body.render(width);
		if (body.length <= previewLines) return [...lines, ...body];
		const hint = new Text(this.display.expanded ? "Ctrl+O 折叠" : "Ctrl+O 展开", 0, 0);
		return [...lines, ...(this.display.expanded ? body : body.slice(0, previewLines)), ...hint.render(width)];
	}
}

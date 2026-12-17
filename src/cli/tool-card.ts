import { Text, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { ToolStart } from "../shared/events.ts";
import type { ToolResult } from "../shared/tools.ts";
import { CachedMessage, type DisplayMode } from "./cached-message.ts";

const states = { success: "成功", error: "失败", cancelled: "已取消", not_started: "未启动", unknown: "结果未知" };
const effects = { none: "无副作用", applied: "副作用已发生", unknown: "副作用未知" };
const previewLines = 5;

function title(name: string, target?: string) {
	return name.charAt(0).toUpperCase() + name.slice(1) + (target ? ` ${target}` : "");
}

export class ToolCard extends CachedMessage {
	private readonly display: { expanded: boolean };
	private readonly redact: (text: string) => string;
	private readonly header = new Text("", 0, 0);
	private readonly body = new Text("", 0, 0);
	private target: string | undefined;
	private label = "";
	private toolName = "";
	private compact: { label: string; suffix: string } | undefined;

	constructor(display: { expanded: boolean }, redact: (text: string) => string) {
		super();
		this.display = display;
		this.redact = redact;
	}

	private setHeader(state: string, details: string, log = "") {
		super.invalidate();
		const { toolName } = this;
		const fold = toolName === "bash" || toolName === "read";
		this.compact = fold
			? {
					label: this.redact(title(toolName, this.target)).replace(/\s+/gu, " "),
					suffix: ` · ${state} · Ctrl+O 展开`,
				}
			: undefined;
		this.header.setText(this.redact(fold ? `${details} · Ctrl+O 折叠${log}` : details));
	}

	start({ toolName, command, path, offset = 1, limit }: ToolStart) {
		this.toolName = toolName;
		this.target = command
			? this.redact(command)
					.trim()
					.replace(/\s+/gu, " ")
					.replace(/^(.{100}).+$/u, "$1…")
			: path;
		this.label = title(toolName, this.target);
		if (toolName === "read") this.label += ` · 从第 ${offset} 行${limit ? `，最多 ${limit} 行` : ""}`;
		this.setHeader("执行中", `${this.label} · 执行中`);
	}

	preview(content: string) {
		super.invalidate();
		this.body.setText(this.redact(content.trimEnd()));
	}

	missing(content?: string) {
		const state = content === undefined ? "结果未知 · 副作用未知" : "执行记录缺失 · 结果未知";
		this.setHeader(state, `${this.label} · ${state}`);
		if (content !== undefined) this.preview(content);
	}

	finish(result: ToolResult, logUnavailable = false) {
		const { toolName, status, sideEffectStatus, details, content } = result;
		this.toolName = toolName;
		const path = typeof details?.path === "string" ? details.path : undefined;
		this.target = path ?? this.target;
		const parts = [title(toolName, this.target), states[status]];
		let body = content;
		let log = "";
		if (toolName === "bash" && typeof details?.output === "string") {
			const { exitCode, durationMs, truncated, logPath, logComplete } = details;
			if (typeof exitCode === "number") parts.push(`退出码 ${exitCode}`);
			if (typeof durationMs === "number") parts.push(`耗时 ${Math.round(durationMs)} ms`);
			const exitFailure =
				typeof exitCode === "number" && exitCode !== 0 && details.stopReason === null && logComplete === true;
			if (result.error && !exitFailure) parts.push(result.error.message);
			if (truncated) parts.push("输出已截断");
			if (logUnavailable) log = "\n临时日志已失效，仅展示已保存的预览";
			else if (typeof logPath === "string") log = `\n${logComplete ? "完整日志" : "部分日志"}：${logPath}`;
			body = details.output;
		} else if (toolName === "write" && status !== "success" && details) {
			if (details.parentsCreated === true) parts.push("已创建父目录");
			if (details.fileCreated === true) parts.push("已创建文件");
			if (typeof details.bytesWritten === "number") parts.push(`已写入 ${details.bytesWritten} 字节`);
		} else if (status === "success" && details) {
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
		const state = states[status] + (sideEffectStatus === "unknown" ? " · 副作用未知" : "");
		this.setHeader(state, parts.join(" · "), log);
		this.preview(body);
	}

	override invalidate() {
		super.invalidate();
		this.header.invalidate();
		this.body.invalidate();
	}

	protected get displayMode(): DisplayMode {
		return this.display.expanded ? "expanded" : "collapsed";
	}

	protected layout(width: number) {
		// 折叠时跳过正文排版，实时输出仅更新展开后可见的内容。
		if (this.compact && !this.display.expanded) {
			const { label, suffix } = this.compact;
			const available = width - visibleWidth(suffix);
			const target = available >= 8 ? truncateToWidth(label, available) : title(this.toolName);
			return new Text(target + suffix, 0, 0).render(width);
		}
		const lines = this.header.render(width);
		const body = this.body.render(width);
		if (this.compact || body.length <= previewLines) return [...lines, ...body];
		const hint = new Text(this.display.expanded ? "Ctrl+O 折叠" : "Ctrl+O 展开", 0, 0);
		return [...lines, ...(this.display.expanded ? body : body.slice(0, previewLines)), ...hint.render(width)];
	}
}

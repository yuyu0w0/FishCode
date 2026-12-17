import {
	Container,
	getTerminalColorMode,
	indexedColor,
	Markdown,
	type MarkdownTheme,
	styleText,
	Text,
	type TextStyle,
	visibleWidth,
} from "@earendil-works/pi-tui";
import type { Transcript } from "../interaction/transcript.ts";
import type { AgentEvent } from "../shared/events.ts";
import { CachedMessage, type DisplayMode } from "./cached-message.ts";
import { SafeStream } from "./render.ts";
import { ToolCard } from "./tool-card.ts";

function style(attributes: TextStyle) {
	return (text: string) => styleText(text, attributes, getTerminalColorMode());
}

const accent = style({ fg: indexedColor(6) });
const muted = style({ dim: true });
interface ThinkingDisplay {
	enabled: boolean;
	expanded: boolean;
}

const theme: MarkdownTheme = {
	heading: accent,
	link: accent,
	linkUrl: muted,
	code: accent,
	codeBlock: style({ fg: indexedColor(2) }),
	codeBlockBorder: muted,
	quote: style({ italic: true }),
	quoteBorder: muted,
	hr: muted,
	listBullet: accent,
	bold: style({ bold: true }),
	italic: style({ italic: true }),
	strikethrough: style({ strikethrough: true }),
	underline: style({ underline: true }),
};

/** 标签独立于 Markdown 源文，避免破坏首行标题、列表或代码块。 */
class AssistantReply extends CachedMessage {
	private readonly body = new Markdown("", 0, 0, theme);
	private readonly stream: SafeStream;
	private content = "";
	private readonly thinking: ThinkingDisplay;
	private readonly reasoningStream: SafeStream;
	private readonly details = new Text("", 0, 0);
	private reasoning = "";
	private startedAt?: number;
	private elapsedMs?: number;

	constructor(secret: string, thinking: ThinkingDisplay) {
		super();
		this.stream = new SafeStream(secret);
		this.thinking = thinking;
		this.reasoningStream = new SafeStream(secret);
	}

	think(text: string, time: number) {
		super.invalidate();
		this.startedAt ??= time;
		this.reasoning += this.reasoningStream.push(text);
	}

	endThinking(time: number) {
		if (this.startedAt === undefined || this.elapsedMs !== undefined) return;
		super.invalidate();
		this.elapsedMs = Math.max(0, time - this.startedAt);
		this.reasoning += this.reasoningStream.flush();
	}

	append(text: string) {
		super.invalidate();
		this.content += this.stream.push(text);
		this.body.setText(this.content);
	}

	finish(committed?: string, reasoning?: string) {
		super.invalidate();
		// 增量可能遗漏或分段不完整。以成功保存的原文为准，失败时保留已收到的部分。
		this.content = committed ?? this.content + this.stream.flush();
		this.body.setText(this.content);
		if (reasoning !== undefined) this.reasoning = reasoning;
	}

	override invalidate() {
		super.invalidate();
		this.body.invalidate();
		this.details.invalidate();
	}

	protected get displayMode(): DisplayMode {
		if (!this.thinking.enabled || (!this.reasoning && this.startedAt === undefined)) return "hidden";
		return this.thinking.expanded ? "expanded" : "collapsed";
	}

	protected layout(width: number) {
		const lines: string[] = [];
		if (this.displayMode !== "hidden") {
			const ms = this.elapsedMs;
			let label = this.startedAt === undefined ? "思考" : "思考中";
			if (ms !== undefined) label = `思考 ${ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`}`;
			const action = this.thinking.expanded ? "折叠" : "展开";
			lines.push(...new Text(muted(`${label} · Ctrl+T ${action}`), 0, 0).render(width));
			if (this.thinking.expanded) {
				this.details.setText(muted(this.reasoning));
				lines.push(...this.details.render(width));
			}
		}
		const label = "FishCode：";
		const prefix = width > visibleWidth(label) + 1 ? label : "";
		const [first, ...rest] = this.body.render(width - visibleWidth(prefix));
		if (first !== undefined) lines.push(accent(prefix) + first, ...rest);
		return lines;
	}
}

/** 同一时刻只有一个活动运行。每轮内按请求和尝试分别维护消息，旧轮次只保留展示组件。 */
export class Conversation extends Container {
	private readonly thinking = { enabled: false, expanded: false };
	private readonly secret: string;
	private readonly redact: (text: string) => string;
	private sessionId = "";
	private runId: string | undefined;
	private readonly replies = new Map<string, AssistantReply>();
	private readonly latest = new Map<string, AssistantReply>();
	private readonly tools = { expanded: false };
	private readonly activeTools = new Map<string, ToolCard>();

	constructor(secret: string, redact: (text: string) => string) {
		super();
		this.secret = secret;
		this.redact = redact;
	}

	open(sessionId: string) {
		this.clear();
		this.activeTools.clear();
		if (this.sessionId !== sessionId) this.tools.expanded = false;
		if (this.sessionId !== sessionId) this.thinking.expanded = false;
		this.sessionId = sessionId;
		this.runId = undefined;
		this.replies.clear();
		this.latest.clear();
	}

	setThinkingEnabled(enabled: boolean) {
		this.thinking.enabled = enabled;
	}

	toggleThinking() {
		if (this.thinking.enabled) this.thinking.expanded = !this.thinking.expanded;
	}

	toggleTools() {
		this.tools.expanded = !this.tools.expanded;
	}

	private addReply() {
		const reply = new AssistantReply(this.secret, this.thinking);
		this.addChild(reply);
		return reply;
	}

	transcript(messages: Transcript["recent"]) {
		for (const message of messages) {
			if (message.role === "tool") {
				const card = new ToolCard(this.tools, this.redact);
				card.start(message.start);
				if (message.result) card.finish(message.result, message.logUnavailable);
				else card.missing(message.content);
				this.addChild(card);
			}
			if (message.role === "user") this.addChild(new Text(this.redact(`你：${message.content}`), 0, 0));
			if (message.role === "assistant" && (message.content || message.reasoningContent)) {
				this.addReply().finish(this.redact(message.content ?? ""), this.redact(message.reasoningContent ?? ""));
			}
		}
	}

	/** 返回 false 时交给逐行渲染器处理补充和运行状态。 */
	accept(event: AgentEvent): boolean {
		if (event.sessionId !== this.sessionId) return true;
		if (event.type === "run_start") this.runId = event.runId;
		if (event.runId !== this.runId) return true;
		const time = Date.parse(event.timestamp);
		if (event.type === "tool_start") {
			const card = new ToolCard(this.tools, this.redact);
			card.start(event.payload);
			this.activeTools.set(event.payload.toolCallId, card);
			this.addChild(card);
		} else if (event.type === "tool_update") {
			this.activeTools.get(event.payload.toolCallId)?.preview(event.payload.content);
		} else if (event.type === "tool_end") {
			const { result } = event.payload;
			const active = this.activeTools.get(result.toolCallId);
			const card = active ?? new ToolCard(this.tools, this.redact);
			if (!active) this.addChild(card);
			card.finish(result);
			this.activeTools.delete(result.toolCallId);
		} else if (event.type === "model_delta" || event.type === "model_end") {
			const { requestId, attemptId, purpose } = event.payload;
			if (purpose === "summary") return true;
			const key = JSON.stringify([requestId, attemptId]);
			let reply = this.replies.get(key);
			if (event.type === "model_end" || event.payload.channel !== "reasoningContent") reply?.endThinking(time);
			if (event.type === "model_end") {
				// 成功尝试可能没有增量，不能把最终消息补给先前失败的尝试。
				if (event.payload.finishReason === "stop" || event.payload.finishReason === "tool_calls") {
					if (reply) this.latest.set(requestId, reply);
					else this.latest.delete(requestId);
				} else if (this.latest.get(requestId) === reply) this.latest.delete(requestId);
				return true;
			}
			if (event.payload.channel === "argumentsJson") return true;
			if (event.payload.channel === "reasoningContent" && !this.thinking.enabled) return true;
			if (!reply) {
				reply = this.addReply();
				this.replies.set(key, reply);
				this.latest.set(requestId, reply);
			}
			if (event.payload.channel === "reasoningContent") reply.think(event.payload.text, time);
			else reply.append(event.payload.text);
		} else if (event.type === "turn_end") {
			const { requestId, content, reasoningContent } = event.payload;
			const last = requestId ? this.latest.get(requestId) : undefined;
			for (const reply of this.replies.values()) {
				reply.endThinking(time);
				if (reply !== last) reply.finish();
			}
			const reasoning = this.thinking.enabled ? reasoningContent : undefined;
			if (last || content || reasoning)
				(last ?? this.addReply()).finish(content && this.redact(content), reasoning && this.redact(reasoning));
			this.replies.clear();
			this.latest.clear();
		} else {
			if (event.type === "run_end") {
				for (const card of this.activeTools.values()) card.missing();
				this.activeTools.clear();
				this.runId = undefined;
			}
			return false;
		}
		return true;
	}
}

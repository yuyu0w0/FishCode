import { Editor, getKeybindings, SelectList, Text, type TUI } from "@earendil-works/pi-tui";
import { COMMAND_HELP } from "../interaction/commands.ts";

const commands = COMMAND_HELP.map(([label, description]) => ({
	label,
	description,
	value: label.split(" ")[0] ?? label,
}));

const plain = (text: string) => text;
const theme = {
	borderColor: plain,
	selectList: { selectedPrefix: plain, selectedText: plain, description: plain, scrollInfo: plain, noMatch: plain },
};

// pi-tui 会展开制表符、合并 CRLF。用单个可见字形保留它们，原有同名字形加变体选择符区分。
function encode(text: string) {
	return text.replace(/[⇥␍]/gu, "$&\uFE00").replaceAll("\t", "⇥").replaceAll("\r", "␍");
}

function decode(text: string) {
	return text.replace(/[⇥␍]\uFE00?/gu, (token) => {
		if (token.length > 1) return token.charAt(0);
		return token === "⇥" ? "\t" : "\r";
	});
}

export class PromptEditor {
	focused = false;
	onSubmit?: (value: string) => void;
	onEscape?: () => void;
	private readonly screen: TUI;
	private readonly redact: (text: string) => string;
	private editor: Editor;
	private paste: string | undefined;
	private menu: SelectList | undefined;
	private readonly histories = new Map<string, string[]>();
	private history: string[] = [];
	private index = -1;
	private draft: Editor | undefined;

	constructor(screen: TUI, redact: (text: string) => string) {
		this.screen = screen;
		this.redact = redact;
		this.editor = new Editor(screen, theme);
	}

	invalidate() {
		this.editor.invalidate();
	}

	open(sessionId: string) {
		this.clear();
		this.history = this.histories.get(sessionId) ?? [];
		this.histories.set(sessionId, this.history);
	}

	remember(text: string) {
		if (this.history[0] === text) return;
		this.history.unshift(text);
		if (this.history.length > 100) this.history.pop();
	}

	clear() {
		this.editor = new Editor(this.screen, theme);
		this.menu = undefined;
		this.index = -1;
		this.draft = undefined;
	}

	get empty() {
		return !this.editor.getText();
	}

	get pasting() {
		return this.paste !== undefined;
	}

	private browse(direction: number) {
		const next = this.index + direction;
		if (next === -1 && this.draft) {
			this.editor = this.draft;
			this.draft = undefined;
		} else {
			const entry = this.history[next];
			if (entry === undefined) return;
			this.draft ??= this.editor;
			this.editor = new Editor(this.screen, theme);
			this.editor.setText(encode(entry));
		}
		this.index = next;
	}

	render(width: number) {
		this.editor.focused = this.focused;
		const text = this.editor.getText();
		const safe = this.redact(text);
		const lines = safe === text ? this.editor.render(width) : new Text(safe, 0, 0).render(width);
		return this.menu ? [...lines, ...this.menu.render(width)] : lines;
	}

	handleInput(data: string) {
		if (data.startsWith("\x1b[200~")) {
			this.menu = undefined;
			this.paste = "";
			data = data.slice(6);
		}
		if (this.paste !== undefined) {
			this.paste += data;
			const end = this.paste.indexOf("\x1b[201~");
			if (end < 0) return;
			const rest = this.paste.slice(end + 6);
			this.editor.insertTextAtCursor(encode(this.paste.slice(0, end)));
			this.paste = undefined;
			if (rest) this.handleInput(rest);
			return;
		}
		const keys = getKeybindings();
		if (keys.matches(data, "tui.input.newLine") || data === "\n") {
			this.menu = undefined;
			this.editor.insertTextAtCursor("\n");
			return;
		}
		const submit = keys.matches(data, "tui.input.submit");
		if (this.menu) {
			if (keys.matches(data, "tui.select.up") || keys.matches(data, "tui.select.down")) {
				this.menu.handleInput(data);
				return;
			}
			const chosen = this.menu.getSelectedItem();
			this.menu = undefined;
			if (keys.matches(data, "tui.select.cancel")) return;
			if (chosen && (submit || keys.matches(data, "tui.input.tab"))) {
				this.editor.insertTextAtCursor(chosen.value.slice(this.editor.getCursor().col));
				return;
			}
		}
		if (submit) {
			const value = decode(this.editor.getText());
			this.clear();
			this.onSubmit?.(value);
		} else if (keys.matches(data, "tui.select.cancel")) this.onEscape?.();
		else {
			const row = this.editor.getCursor().line;
			if (keys.matches(data, "tui.editor.cursorUp") && row === 0 && this.history.length) return this.browse(1);
			if (keys.matches(data, "tui.editor.cursorDown") && this.draft && row === this.editor.getLines().length - 1)
				return this.browse(-1);
			this.editor.handleInput(data.replace(/[⇥␍]/gu, "$&\uFE00"));
			const { line, col } = this.editor.getCursor();
			if (line !== 0) return;
			const prefix = this.editor.getText().slice(0, col);
			if (!prefix.startsWith("/")) return;
			const items = commands.filter(({ value }) => value.startsWith(prefix) && value !== prefix);
			if (items.length) this.menu = new SelectList(items, commands.length, theme.selectList);
		}
	}
}

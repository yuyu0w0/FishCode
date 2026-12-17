import { type AutocompleteProvider, Editor, getKeybindings, SelectList, Text, type TUI } from "@earendil-works/pi-tui";
import { wordWrapLine } from "@earendil-works/pi-tui/dist/components/editor.js";
import { COMMAND_HELP } from "../interaction/commands.ts";
import { MAX_PATH_CANDIDATES } from "./path-completion.ts";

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

// pi-tui 会展开制表符、合并 CRLF。控制符和同名字形各用一个带不同变体选择符的字素表示。
function encode(text: string) {
	return text.replace(/[⇥␍]/gu, "$&\uFE00").replaceAll("\t", "⇥\uFE01").replaceAll("\r", "␍\uFE01");
}

function decode(text: string) {
	return text.replace(/[⇥␍][\uFE00\uFE01]/gu, (token) => {
		if (token.endsWith("\uFE00")) return token.charAt(0);
		return token.startsWith("⇥") ? "\t" : "\r";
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
	private savedEditor: Editor | undefined;

	private readonly paths: AutocompleteProvider;

	constructor(screen: TUI, redact: (text: string) => string, paths: AutocompleteProvider) {
		this.screen = screen;
		this.redact = redact;
		this.paths = paths;
		this.editor = this.createEditor();
	}

	private createEditor() {
		const editor = new Editor(this.screen, theme, { autocompleteMaxVisible: MAX_PATH_CANDIDATES });
		editor.setAutocompleteProvider(this.paths);
		return editor;
	}

	invalidate() {
		this.editor.invalidate();
	}

	open(sessionId: string, inputs: readonly string[] = []) {
		this.clear();
		// 同一进程内还可调回收尾时拒收的草稿。
		this.history = this.histories.get(sessionId) ?? inputs.toReversed();
		this.histories.set(sessionId, this.history);
	}

	remember(text: string) {
		if (this.history[0] === text) return;
		this.history.unshift(text);
		if (this.history.length > 100) this.history.pop();
	}

	clear() {
		this.editor = this.createEditor();
		this.menu = undefined;
		this.index = -1;
		this.savedEditor = undefined;
	}

	get empty() {
		return !this.editor.getText();
	}

	get pasting() {
		return this.paste !== undefined;
	}

	private browse(direction: 1 | -1) {
		const { line, col } = this.editor.getCursor();
		const lines = this.editor.getLines();
		if (line !== (direction === 1 ? 0 : lines.length - 1)) return false;
		// 光标还在折行内部时，方向键由编辑器处理。
		const chunks = wordWrapLine(lines[line] ?? "", Math.max(1, this.screen.terminal.columns - 1));
		if (direction === 1 ? col >= (chunks[1]?.startIndex ?? Infinity) : col < (chunks.at(-1)?.startIndex ?? 0))
			return false;
		const next = this.index + direction;
		if (next === -1 && this.savedEditor) {
			this.editor = this.savedEditor;
			this.savedEditor = undefined;
		} else {
			const entry = this.history[next];
			if (entry === undefined) return false;
			this.savedEditor ??= this.editor;
			this.editor = this.createEditor();
			this.editor.setText(encode(entry));
			this.editor.onChange = () => {
				this.index = -1;
			};
		}
		this.index = next;
		return true;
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
		if (
			this.editor.isShowingAutocomplete() &&
			(keys.matches(data, "tui.select.confirm") ||
				keys.matches(data, "tui.select.cancel") ||
				keys.matches(data, "tui.select.up") ||
				keys.matches(data, "tui.select.down") ||
				keys.matches(data, "tui.input.tab"))
		) {
			this.editor.handleInput(data);
			return;
		}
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
			const saved = this.savedEditor;
			this.clear();
			if (saved) this.editor = saved;
			this.onSubmit?.(value);
		} else if (keys.matches(data, "tui.select.cancel")) {
			// 重置补全提供器还会取消未展示的请求，避免迟到的单项补全改写输入。
			this.editor.setAutocompleteProvider(this.paths);
			this.onEscape?.();
		} else {
			if (keys.matches(data, "tui.editor.cursorUp") && this.history.length && this.browse(1)) return;
			if (keys.matches(data, "tui.editor.cursorDown") && this.index >= 0 && this.browse(-1)) return;
			if (/[⇥␍]/u.test(data)) this.editor.insertTextAtCursor(encode(data));
			else this.editor.handleInput(data);
			const { line, col } = this.editor.getCursor();
			if (line !== 0) return;
			const prefix = this.editor.getText().slice(0, col);
			if (!prefix.startsWith("/")) return;
			const items = commands.filter(({ value }) => value.startsWith(prefix) && value !== prefix);
			if (items.length) this.menu = new SelectList(items, commands.length, theme.selectList);
		}
	}
}

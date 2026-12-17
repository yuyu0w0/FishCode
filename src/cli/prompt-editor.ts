import { type AutocompleteProvider, Editor, getKeybindings, SelectList, Text, type TUI } from "@earendil-works/pi-tui";
import { wordWrapLine } from "@earendil-works/pi-tui/dist/components/editor.js";
import { COMMAND_HELP } from "../interaction/commands.ts";
import { rememberInput } from "../interaction/transcript.ts";
import { MAX_PATH_CANDIDATES } from "./path-completion.ts";

const commands = COMMAND_HELP.map(([label, description]) => ({
	label,
	description,
	value: label.split(" ")[0] ?? label,
}));

const plain = (text: string) => text;
export function menuStart(selected: number, count: number, total: number) {
	return Math.max(0, Math.min(selected - Math.floor(count / 2), total - count));
}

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
	private bottomBorder = "";

	private readonly paths: AutocompleteProvider;

	constructor(screen: TUI, redact: (text: string) => string, paths: AutocompleteProvider) {
		this.screen = screen;
		this.redact = redact;
		this.paths = paths;
		this.editor = this.createEditor();
	}

	private createEditor() {
		const editor = new Editor(
			this.screen,
			{
				...theme,
				borderColor: (line) => {
					this.bottomBorder = line;
					return line;
				},
			},
			{ autocompleteMaxVisible: MAX_PATH_CANDIDATES },
		);
		editor.setAutocompleteProvider(this.paths);
		return editor;
	}

	invalidate() {
		this.editor.invalidate();
	}

	open(sessionId: string, inputs: readonly string[] = []) {
		this.clear();
		// 同一进程内还可调回收尾时拒收的草稿。
		this.history = this.histories.get(sessionId) ?? [...inputs];
		this.histories.set(sessionId, this.history);
	}

	remember(text: string) {
		rememberInput(this.history, text);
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

	render(width: number, available = this.screen.terminal.rows) {
		this.editor.focused = this.focused;
		const text = this.editor.getText();
		const safe = this.redact(text);
		const lines = safe === text ? this.editor.render(width) : new Text(safe, 0, 0).render(width);
		// Pi 创建路径列表时固定可见行数。缩放时只裁剪下边框之后的候选，保留实际选择。
		if (!this.menu && !this.editor.isShowingAutocomplete()) return lines;
		const start = this.menu ? lines.length : lines.lastIndexOf(this.bottomBorder) + 1;
		if (!start) return lines;
		const choices = this.menu?.render(width) ?? lines.slice(start);
		const count = Math.max(1, available - start);
		const selected = choices.findIndex((row) => row.startsWith("→ "));
		const offset = menuStart(selected, count, choices.length);
		return [...lines.slice(0, start), ...choices.slice(offset, offset + count)];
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
			// Windows Terminal 用单独的 CR 传递粘贴换行，已有 CRLF 保留原样。
			const pasted = this.paste.slice(0, end).replace(/\r(?!\n)/g, "\n");
			this.editor.insertTextAtCursor(encode(pasted));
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

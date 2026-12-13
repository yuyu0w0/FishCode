import type { Terminal } from "@earendil-works/pi-tui";
import xterm from "@xterm/headless";

/** 用终端模拟器还原光标移动、覆盖和换行后的可见内容。 */
export class SimulatedTerminal implements Terminal {
	readonly columns = 100;
	readonly rows = 30;
	readonly kittyProtocolActive = false;
	private readonly screen = new xterm.Terminal({ cols: this.columns, rows: this.rows, allowProposedApi: true });
	private onInput?: (data: string) => void;
	cursorVisible = true;
	output = "";

	get active() {
		return !!this.onInput;
	}

	get text() {
		const buffer = this.screen.buffer.active;
		return Array.from({ length: buffer.length }, (_, index) => buffer.getLine(index)?.translateToString(true)).join(
			"\n",
		);
	}

	start(onInput: (data: string) => void) {
		this.onInput = onInput;
	}
	stop() {
		delete this.onInput;
	}
	send(value: string) {
		for (const key of value) this.key(key);
	}
	key(data: string) {
		if (!this.onInput) throw new Error("终端未启动");
		this.onInput(data);
	}
	write(data: string) {
		this.output += data;
		this.screen.write(data);
	}
	hideCursor() {
		this.cursorVisible = false;
	}
	showCursor() {
		this.cursorVisible = true;
	}
	async drainInput() {}
	moveBy(lines: number) {
		if (lines) this.write(`\u001b[${Math.abs(lines)}${lines > 0 ? "B" : "A"}`);
	}
	clearLine() {
		this.write("\u001b[K");
	}
	clearFromCursor() {
		this.write("\u001b[J");
	}
	clearScreen() {
		this.write("\u001b[2J\u001b[H");
	}
	setTitle() {}
	setProgress() {}
	setProgramStatus() {}
}

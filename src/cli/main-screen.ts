import { ProcessTerminal, TuiMainScreen, type TuiStopOptions } from "@earendil-works/pi-tui";

function asError(error: unknown) {
	return error instanceof Error ? error : new Error(String(error));
}

/** 输入、窗口变化和运行事件共用一帧。首帧与退出时仍可同步绘制。 */
export class MainScreen extends TuiMainScreen {
	private frame: NodeJS.Timeout | undefined;
	private nextFrame = 0;
	private forceRedraw = false;
	onFailure?: () => void;
	failure?: Error;
	private wasRaw = false;

	private readonly fail = (error: Error) => {
		if (this.failure) return;
		this.failure = error;
		this.stop({ preserveScreen: true });
		this.onFailure?.();
	};

	override start() {
		if (this.terminal instanceof ProcessTerminal) {
			this.wasRaw = process.stdin.isRaw;
			process.stdout.on("error", this.fail);
		}
		super.start();
	}

	// 普通按键在 Pi 内部直接触发 doRender，也要走同一个定时器和故障处理。
	protected override doRender() {
		this.requestRender();
	}

	override requestRender(force = false) {
		if (this.stopped) return;
		this.forceRedraw ||= force;
		if (this.frame) return;
		this.frame = setTimeout(() => this.renderNow(), Math.max(0, Math.ceil(this.nextFrame - performance.now())));
	}

	override renderNow(force = false) {
		if (this.stopped) return;
		clearTimeout(this.frame);
		this.frame = undefined;
		this.nextFrame = performance.now() + 1000 / 30;
		const redraw = force || this.forceRedraw;
		this.forceRedraw = false;
		try {
			if (redraw) this.resetRenderState();
			super.doRender();
		} catch (error) {
			// 首帧异常由启动入口处理。接收输入后只能停止，不能换界面重放任务。
			if (!this.onFailure) throw error;
			this.fail(asError(error));
		}
	}

	override stop(options?: TuiStopOptions) {
		if (this.stopped) return;
		clearTimeout(this.frame);
		try {
			super.stop(options);
		} catch (error) {
			// Pi 在恢复光标和键盘前可能还要移动光标，输出断开时也要释放输入。
			this.failure ??= asError(error);
			try {
				this.terminal.showCursor();
			} catch {
				// 输出已不可用，仍尝试恢复输入模式。
			}
			try {
				this.terminal.stop();
			} catch {
				if (this.terminal instanceof ProcessTerminal) {
					process.stdin.pause();
					try {
						process.stdin.setRawMode(this.wasRaw);
					} catch {
						// 终端可能已断开，保留最初的错误。
					}
				}
			}
		} finally {
			if (this.terminal instanceof ProcessTerminal) process.stdout.off("error", this.fail);
		}
	}
}

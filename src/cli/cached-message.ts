import type { Component } from "@earendil-works/pi-tui";

export type DisplayMode = "hidden" | "collapsed" | "expanded";

/** 只保留最近一次排版，避免长会话每帧重新拼装已完成的消息。 */
export abstract class CachedMessage implements Component {
	private cache: { width: number; display: DisplayMode; lines: string[] } | undefined;

	protected abstract get displayMode(): DisplayMode;
	protected abstract layout(width: number): string[];

	invalidate() {
		this.cache = undefined;
	}

	render(width: number) {
		const display = this.displayMode;
		if (this.cache?.width !== width || this.cache.display !== display) {
			this.cache = { width, display, lines: this.layout(width) };
		}
		return this.cache.lines;
	}
}

import { join } from "node:path";
import { PassThrough } from "node:stream";
import { expect, vi } from "vitest";
import { runCli } from "../../src/cli/main.ts";
import type { ModelResponse } from "../../src/model/types.ts";
import { type ModelStep, ScriptedModel } from "./scripted-model.ts";
import { SimulatedTerminal } from "./simulated-terminal.ts";

export function answer(content = "已完成", reasoningContent: string | null = null): ModelResponse {
	return {
		message: {
			role: "assistant",
			messageId: crypto.randomUUID(),
			createdAt: new Date().toISOString(),
			content,
			reasoningContent,
			toolCalls: [],
		},
		finishReason: "stop",
		usage: { inputTokens: null, outputTokens: null, totalTokens: null, cacheHitTokens: null, cacheMissTokens: null },
		usageIncomplete: true,
	};
}

export function batch(...calls: [string, object][]): ModelStep {
	const toolCalls = calls.map(([toolName, args], index) => ({
		toolCallId: String(index),
		toolName,
		argumentsJson: JSON.stringify(args),
	}));
	return () => {
		const response = answer("");
		return { ...response, finishReason: "tool_calls", message: { ...response.message, toolCalls } };
	};
}

export function waitForText(screen: SimulatedTerminal, timeout = 7000) {
	return (text: string) => vi.waitFor(() => expect(screen.text).toContain(text), { timeout });
}

export async function launchTui(
	root: string,
	steps: ModelStep[],
	argv: string[] = [],
	writeError?: (text: string) => void,
) {
	const screen = new SimulatedTerminal();
	const model = new ScriptedModel(steps);
	const result = runCli(argv, {
		cwd: root,
		terminal: true,
		tuiTerminal: screen,
		...(writeError && { writeError }),
		model,
		input: new PassThrough(),
		env: { FISHCODE_HOME: join(root, "state"), DEEPSEEK_API_KEY: "offline-key", DEEPSEEK_THINKING: "enabled" },
	});
	const visible = waitForText(screen);
	await visible("空闲");
	return {
		screen,
		model,
		visible,
		result,
		async exit() {
			if (screen.active) screen.send("\x1b\u0015/exit\r");
			expect(await result).toBe(0);
		},
	};
}

export function pause() {
	let release = () => {};
	const wait = new Promise<void>((done) => {
		release = done;
	});
	return { wait, release };
}

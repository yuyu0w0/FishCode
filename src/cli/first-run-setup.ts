import { randomUUID } from "node:crypto";
import { link, mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Key } from "node:readline";
import { createInterface } from "node:readline/promises";
import type { Readable } from "node:stream";
import type { ConfigEnvironment } from "../config/defaults.ts";
import { loadConfig, MissingApiKeyError } from "../config/load-config.ts";
import { terminalText } from "./render.ts";

export interface InterruptSignals {
	on(event: "SIGINT", listener: () => void): void;
	off(event: "SIGINT", listener: () => void): void;
}

interface SetupTerminal {
	readonly input: Readable;
	readonly write: (text: string) => void;
	readonly signals: InterruptSignals;
}

async function readSetup(terminal: SetupTerminal, env: ConfigEnvironment, dotenvPath: string): Promise<string | null> {
	const { input, write, signals } = terminal;
	// readline 处理输入与编辑，回显只使用输入长度，避免写出原始 Key。
	const reader = createInterface({ input, terminal: true, historySize: 0 });
	const controller = new AbortController();
	const { signal } = controller;
	const cancel = () => controller.abort();
	reader.on("SIGINT", cancel);
	reader.on("close", cancel);
	signals.on("SIGINT", cancel);
	let displayed = 0;
	const echoMask = (_character: string | undefined, key?: Key) => {
		if (signal.aborted || key?.name === "return" || key?.name === "enter") return;
		const length = reader.line.length;
		const delta = length - displayed;
		if (delta > 0) write("*".repeat(delta));
		if (delta < 0) write("\b \b".repeat(-delta));
		displayed = length;
	};
	input.on("keypress", echoMask);
	try {
		write(`FishCode 首次配置。按 Ctrl+C 取消。配置将明文保存到 ${terminalText(dotenvPath)}\n`);
		write("请输入 DeepSeek API Key（以 * 显示）：");
		const key = (await reader.question("", { signal })).trim();
		input.off("keypress", echoMask);
		write("\n");
		if (!/^[A-Za-z0-9._~+/=-]+$/.test(key)) throw new Error("DeepSeek API Key 为空或包含无效字符");
		await loadConfig({ ...env, DEEPSEEK_API_KEY: key });
		signal.throwIfAborted();
		return `DEEPSEEK_API_KEY=${key}\n`;
	} catch (error) {
		if (!signal.aborted) throw error;
		write("\n已取消首次配置。\n");
		return null;
	} finally {
		input.off("keypress", echoMask);
		signals.off("SIGINT", cancel);
		reader.close();
	}
}

export async function loadStartupConfig(env: ConfigEnvironment, terminal?: SetupTerminal) {
	let dotenvPath: string;
	try {
		return await loadConfig(env);
	} catch (error) {
		if (!terminal || !(error instanceof MissingApiKeyError) || !error.missingDotenv) throw error;
		dotenvPath = error.missingDotenv;
	}
	const contents = await readSetup(terminal, env, dotenvPath);
	if (contents === null) return null;

	const directory = dirname(dotenvPath);
	await mkdir(directory, { recursive: true, mode: 0o700 });
	const pending = join(directory, `.env.${randomUUID()}.tmp`);
	try {
		await writeFile(pending, contents, { flag: "wx", mode: 0o600 });
		// 先写入完整内容，再排他地发布 .env，保留同时启动的另一进程已写好的配置。
		await link(pending, dotenvPath);
		terminal.write(`已保存 FishCode 配置 ${terminalText(dotenvPath)}\n`);
	} catch (error) {
		if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
	} finally {
		await rm(pending, { force: true });
	}
	return loadConfig(env);
}

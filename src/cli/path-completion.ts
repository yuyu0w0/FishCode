import { readdir, readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { type AutocompleteProvider, fuzzyFilter } from "@earendil-works/pi-tui";
import ignore from "ignore";
import { createWorkspace, type Workspace } from "../platform/workspace.ts";

interface Rules {
	base: string;
	matcher: ignore.Ignore;
}

async function list(workspace: Workspace, base: string, inherited: Rules[], signal: AbortSignal) {
	const directory = await workspace.resolveDirectory(base || ".");
	const entries = await readdir(directory, { withFileTypes: true });
	const rules = [...inherited];
	if (entries.some((entry) => entry.name === ".gitignore" && entry.isFile())) {
		const patterns = await readFile(join(directory, ".gitignore"), { encoding: "utf8", signal });
		rules.unshift({ base, matcher: ignore({ ignorecase: process.platform === "win32" }).add(patterns) });
	}
	const paths: string[] = [];
	for (const entry of entries) {
		signal.throwIfAborted();
		// 仅遍历真实目录，既不跟随链接也不经由别名绕过忽略规则。
		if (!entry.isDirectory() && !entry.isFile()) continue;
		if (/^(?:\.git|node_modules)$/iu.test(entry.name) || /["\\\p{Cc}]/u.test(entry.name)) continue;
		const path = base + entry.name + (entry.isDirectory() ? "/" : "");
		let ignored = false;
		for (const rule of rules) {
			const result = rule.matcher.test(path.slice(rule.base.length));
			if (result.ignored || result.unignored) {
				ignored = result.ignored;
				break;
			}
		}
		if (!ignored) paths.push(path);
	}
	return { paths, rules };
}

async function candidates(workspace: Workspace, query: string, recursive: boolean, signal: AbortSignal) {
	const parts = query.replaceAll("\\", "/").replace(/^\.\//, "").split("/");
	const fragment = parts.pop()?.toLowerCase() ?? "";
	let base = "";
	let current = await list(workspace, base, [], signal);
	for (const part of parts) {
		base += `${part}/`;
		if (!current.paths.includes(base)) return [];
		current = await list(workspace, base, current.rules, signal);
	}
	if (recursive) {
		const results: string[] = [];
		const queue = [current];
		for (const { paths, rules } of queue) {
			for (const path of paths) {
				signal.throwIfAborted();
				results.push(path);
				if (!path.endsWith("/")) continue;
				try {
					queue.push(await list(workspace, path, rules, signal));
				} catch {
					// 跳过搜索期间消失或不可访问的子目录。
					signal.throwIfAborted();
				}
			}
		}
		return fuzzyFilter(results, fragment, (path) => basename(path)).slice(0, 20);
	}
	return current.paths
		.filter((path) => path.slice(base.length).toLowerCase().startsWith(fragment))
		.sort()
		.slice(0, 20);
}

export async function pathCompletion(root: string, redact: (text: string) => string): Promise<AutocompleteProvider> {
	const workspace = await createWorkspace(root);
	return {
		async getSuggestions(lines, line, col, { force, signal }) {
			const text = lines[line]?.slice(0, col) ?? "";
			const prefix = /(?:^|\s)(@?"[^"]*|[^\s"]*)$/u.exec(text)?.[1];
			if (prefix === undefined) return null;
			const reference = prefix.startsWith("@");
			if (!reference && !force) return null;
			try {
				const paths = await candidates(workspace, prefix.replace(/^@?"?/, ""), reference, signal);
				return {
					prefix,
					items: paths.map((path) => {
						const literal = path.startsWith("@") ? `./${path}` : path;
						const value = /\s/u.test(path) ? `"${literal}"` : literal;
						return { value: reference ? `@${value}` : value, label: redact(path) };
					}),
				};
			} catch {
				// 目录可能在输入期间被删除、失去访问权限或取消搜索。
				return null;
			}
		},
		applyCompletion(lines, cursorLine, cursorCol, { value }, prefix) {
			const line = lines[cursorLine] ?? "";
			const before = line.slice(0, cursorCol);
			if (!before.endsWith(prefix)) return { lines, cursorLine, cursorCol };
			const after = line.slice(cursorCol);
			const suffix = /^@?"/.test(prefix) && after.startsWith('"') ? after.slice(1) : after;
			const next = before.slice(0, cursorCol - prefix.length) + value;
			const updated = [...lines];
			updated[cursorLine] = next + suffix;
			return { lines: updated, cursorLine, cursorCol: next.length - Number(value.endsWith('/"')) };
		},
	};
}

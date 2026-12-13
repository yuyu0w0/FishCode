import { parseArgs } from "node:util";

export function startupArguments(args: readonly string[]) {
	const { values, tokens } = parseArgs({
		args: [...args],
		options: { workspace: { type: "string" }, session: { type: "string" }, prompt: { type: "string" } },
		tokens: true,
	});
	const seen = new Set<string>();
	for (const token of tokens) {
		if (token.kind !== "option") continue;
		if (seen.has(token.name) || !token.value?.trim())
			throw new Error(`--${token.name} 必须提供一个非空值且只能指定一次`);
		seen.add(token.name);
	}
	return values;
}

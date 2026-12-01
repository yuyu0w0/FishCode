import type { Stats } from "node:fs";
import { open } from "node:fs/promises";
import type { ToolsConfig } from "../config/defaults.ts";
import { createFileAccess } from "../platform/file-access.ts";
import { type Workspace, WorkspacePathError } from "../platform/workspace.ts";
import { ToolRegistry } from "../tool-runtime/registry.ts";
import { createBashTool } from "./bash.ts";
import { createEditTool } from "./edit.ts";
import { createReadTool } from "./read.ts";
import { createWriteTool } from "./write.ts";

interface BuiltinToolOptions {
	readonly config?: Partial<ToolsConfig>;
	readonly bash?: Parameters<typeof createBashTool>[1];
}

export function createBuiltinToolRegistry(workspace: Workspace, options: BuiltinToolOptions = {}): ToolRegistry {
	const files = createFileAccess(workspace);
	const registry = new ToolRegistry();
	const logs = new Map<string, Stats>();
	registry.register(
		createReadTool(
			{
				async openRead(path, signal) {
					const expected = logs.get(path);
					if (!expected) return files.openRead(path, signal);
					signal.throwIfAborted();
					const file = await open(path, "r");
					try {
						const actual = await file.stat();
						if (!actual.isFile() || actual.dev !== expected.dev || actual.ino !== expected.ino) {
							throw new WorkspacePathError("outside_workspace", path, "Bash 临时日志已被替换");
						}
						signal.throwIfAborted();
						return file;
					} catch (error) {
						await file.close();
						throw error;
					}
				},
			},
			options.config,
		),
	);
	registry.register(
		createBashTool(workspace, { ...options.config, ...options.bash }, (path, info) => logs.set(path, info)),
	);
	registry.register(createEditTool(workspace, { files }));
	registry.register(createWriteTool(workspace, { files }));
	return registry;
}

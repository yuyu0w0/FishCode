import type { ToolsConfig } from "../config/defaults.ts";
import { createFileAccess } from "../platform/file-access.ts";
import type { Workspace } from "../platform/workspace.ts";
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
	registry.register(createReadTool(files, options.config));
	registry.register(createBashTool(workspace, { ...options.config, ...options.bash }));
	registry.register(createEditTool(workspace, { files }));
	registry.register(createWriteTool(workspace, { files }));
	return registry;
}

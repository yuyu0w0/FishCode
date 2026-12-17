/** 只解析文件工具参数最前面的一个引用标记。./@名称 始终是字面路径。 */
export function fileToolPath(input: string): string {
	if (!input.startsWith("@")) return input;
	const path = input.slice(1);
	return path.startsWith('"') && path.endsWith('"') ? path.slice(1, -1) : path;
}

/** 让补全结果和续接核查中的文件名可直接作为新调用的参数。 */
export function literalFilePath(path: string): string {
	return path.startsWith("@") ? `./${path}` : path;
}

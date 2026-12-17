import type { AppError, JsonObject } from "../shared/errors.ts";

/** 系统提示词可描述的工具，顺序即输出顺序，保证前缀稳定。 */
const KNOWN_TOOLS = ["read", "bash", "edit", "write"] as const;

export type PromptToolName = (typeof KNOWN_TOOLS)[number];
export type PromptPlatform = "win32" | "linux" | "darwin";
export type PromptShell = "git-bash" | "bash";

export interface SystemPromptInput {
	/** 工作区根目录的绝对路径。 */
	readonly workspaceRoot: string;
	readonly platform: PromptPlatform;
	readonly shell: PromptShell;
	/** 已注册的工具名称；必须是 read、bash、edit、write 的非空子集。 */
	readonly toolNames: readonly string[];
	/** 项目规则原文（AGENTS.md），为空或仅含空白时省略整段。 */
	readonly projectRules: string | null;
}

export class SystemPromptError extends Error implements AppError {
	readonly code = "config_error";
	readonly retryable = false;
	readonly details: JsonObject | null;

	constructor(message: string, details: JsonObject | null) {
		super(message);
		this.name = "SystemPromptError";
		this.details = details;
	}
}

/** 工具条目：行首固定为“- 工具名：”，便于测试校验工具集合。 */
const TOOL_SUMMARIES: Record<PromptToolName, string> = {
	read: "读取工作区内的文本文件（带行号，可分页）。",
	bash: "在工作区根目录运行 Bash 命令，用于查找、搜索、查看状态和运行检查。",
	edit: "按唯一原文片段精确替换文件内容，并返回差异。",
	write: "创建新文件，或在显式允许时整文件覆盖。",
};

/** 各工具的专属使用规则；工具未注册时整组省略。 */
const TOOL_RULES: Record<PromptToolName, readonly string[]> = {
	read: [
		"修改文件前先用 read 读取当前原文；结果给出 nextOffset 时用 offset 继续读取。",
		"多个互不依赖的 read 可在同一轮一起发出。",
	],
	bash: [
		"通过 bash 运行 rg、ls、find、git status、git diff 等命令定位代码；大文件先用 rg -n 找到行号再分段读取。",
		"不要用 bash 修改文件（如 sed -i、重定向写入、heredoc 写文件）；文件修改只通过 edit 或 write 完成。",
		"不要运行交互式或常驻命令（开发服务器、watch、REPL、等待确认的命令）；长命令显式设置 timeout 并使用非交互参数。",
		"输出被截断时，结果会给出完整日志路径，可用 read 按 offset 查看。",
	],
	edit: [
		"edit 的每个 oldText 必须取自最近一次读取的原文，且在文件中唯一；同一文件的多处修改放进同一次调用的 edits。",
		"edit 报告无匹配或多处匹配时，重新读取文件并扩大 oldText 的上下文后重试，不要凭记忆猜测原文。",
	],
	write: ["只有新建文件或确需整文件重写时才使用 write；覆盖已有文件必须显式设置 overwrite=true。"],
};

/** 校验工具名称并按固定顺序返回。 */
function normalizeTools(toolNames: readonly string[]): PromptToolName[] {
	if (toolNames.length === 0) throw new SystemPromptError("系统提示词至少需要一个已注册工具", null);
	const seen = new Set<string>();
	for (const name of toolNames) {
		if (!(KNOWN_TOOLS as readonly string[]).includes(name)) {
			throw new SystemPromptError(`系统提示词不支持工具 ${name}`, { toolName: name });
		}
		if (seen.has(name)) throw new SystemPromptError(`工具 ${name} 重复出现`, { toolName: name });
		seen.add(name);
	}
	return KNOWN_TOOLS.filter((name) => seen.has(name));
}

/** 将 Windows 盘符路径转为 Git Bash 的 /盘符/... 形式。 */
function toMsysPath(path: string): string {
	const match = /^([A-Za-z]):(\/.*)?$/.exec(path);
	if (!match) return path;
	return `/${(match[1] ?? "").toLowerCase()}${match[2] ?? ""}`;
}

function section(tag: string, body: string): string {
	return `<${tag}>\n${body}\n</${tag}>`;
}

function bullets(lines: readonly string[]): string {
	return lines.map((line) => `- ${line}`).join("\n");
}

function buildEnvironment(input: SystemPromptInput): string {
	const root = input.workspaceRoot.replace(/\\/g, "/");
	const lines =
		input.shell === "git-bash"
			? [
					`工作区根目录：${root}（在 Git Bash 中为 ${toMsysPath(root)}）`,
					`平台：${input.platform}；命令通过 Git Bash 执行，路径使用正斜杠。`,
				]
			: [`工作区根目录：${root}`, `平台：${input.platform}；命令通过 Bash 执行。`];
	lines.push("文件工具只能访问工作区；bash 的工作目录限制不是沙箱，命令本身不受隔离。");
	return section("environment", lines.join("\n"));
}

function buildTools(tools: readonly PromptToolName[]): string {
	const entries = tools.map((name) => `- ${name}：${TOOL_SUMMARIES[name]}`).join("\n");
	const rules = tools.flatMap((name) => TOOL_RULES[name]);
	if (tools.some((name) => name !== "bash")) {
		rules.push(
			'@名称 和 @"带 空格的名称" 引用工作区路径，消息只提供位置，按需读取文件。文件工具的 path 可直接使用引用。真实名称以 @ 开头时写 ./@名称，引用写 @./@名称。Bash 参数不解析引用。',
		);
	}
	const serial = tools.filter((name) => name !== "read");
	if (serial.length > 0) rules.push(`${serial.join("、")} 会被依次串行执行，不要依赖它们并行。`);
	rules.push("工具结果为 unknown 或副作用不明时，先核实文件的实际状态，再决定是否重做，不要盲目重复写入。");
	return section("tools", `${entries}\n\n使用规则：\n${bullets(rules)}`);
}

const CODING_RULES = section(
	"coding_rules",
	bullets([
		"遵守项目规则和现有代码风格，只做完成任务所需的最小改动。",
		"修改后运行与改动相关的检查或测试，并查看完整输出。",
		"只依据工具结果声称“已修改”或“已验证”；计划、推测或模型自述都不算完成。未验证时如实说明。",
		"上下文中的摘要只用于定位；编辑前必须重新读取当前原文。",
	]),
);

const REPORTING = section(
	"reporting",
	bullets([
		"任务完成或无法继续时给出最终回答：列出修改的文件、执行的检查及其退出码、未完成项及原因。",
		"需要用户决定时停止并提问，不要自行扩大任务范围。",
		"运行中收到的追加用户消息是对当前任务的修正，与之前要求冲突时以最新一条为准。",
	]),
);

const PRIORITY = section(
	"priority",
	bullets([
		"指令冲突时的优先级：用户当前指令 > 项目规则 > 以上默认规范。",
		"无论项目规则如何，都不要自动提交或推送 Git，也不要把 bash 的目录限制当作安全隔离。",
	]),
);

/**
 * 组装系统提示词正文。纯函数：不读取文件、环境变量或时钟，相同输入输出逐字节相同。
 * 段落顺序固定，变化最大的项目规则放在最后，以利于前缀缓存。
 */
export function buildSystemPrompt(input: SystemPromptInput): string {
	const tools = normalizeTools(input.toolNames);
	const parts = [
		"你是 FishCode，一个在用户代码仓库中工作的编码代理。你通过工具读取代码、执行命令、编辑和创建文件，完成用户交给的编码任务，并如实汇报结果。",
		buildEnvironment(input),
		buildTools(tools),
		CODING_RULES,
		REPORTING,
		PRIORITY,
	];
	const rules = input.projectRules;
	// 项目规则原文嵌入，不裁剪、不转义、不截断
	if (rules !== null && rules.trim() !== "") {
		parts.push(
			`以下是项目规则原文，来自工作区的 AGENTS.md：\n<project_rules source="AGENTS.md">\n${rules}\n</project_rules>`,
		);
	}
	return parts.join("\n\n");
}

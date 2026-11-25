import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { buildSystemPrompt, type SystemPromptInput } from "../../src/agent/system-prompt.ts";

vi.mock("node:crypto", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:crypto")>();
	return { ...actual, randomUUID: vi.fn(actual.randomUUID) };
});

const baseInput: SystemPromptInput = {
	workspaceRoot: "E:\\Code\\Demo",
	platform: "win32",
	shell: "git-bash",
	toolNames: ["read", "bash", "edit", "write"],
	projectRules: null,
};

const rules = "## 规则\r\n\r\n- 代码注释使用中文\r\n- 不使用 `any`\r\n\n  末尾空白  \n";

/** 提取行首“- 工具名：”格式的工具条目。 */
function toolEntries(prompt: string): string[] {
	return [...prompt.matchAll(/^- (\w+)：/gm)].map((match) => match[1] ?? "");
}

describe("buildSystemPrompt", () => {
	it("无项目规则时的完整文本", () => {
		expect(buildSystemPrompt(baseInput)).toMatchSnapshot();
	});

	it("有项目规则时的完整文本", () => {
		expect(buildSystemPrompt({ ...baseInput, projectRules: rules })).toMatchSnapshot();
	});

	it("相同输入逐字节一致，工具顺序不影响输出", () => {
		const first = buildSystemPrompt(baseInput);
		expect(buildSystemPrompt(baseInput)).toBe(first);
		expect(buildSystemPrompt({ ...baseInput, toolNames: ["write", "edit", "bash", "read"] })).toBe(first);
	});

	it("工具条目恰为已注册的四个工具", () => {
		expect(toolEntries(buildSystemPrompt(baseInput))).toEqual(["read", "bash", "edit", "write"]);
	});

	it("未注册的工具不出现条目及专属指引", () => {
		const prompt = buildSystemPrompt({ ...baseInput, toolNames: ["read", "bash"] });
		expect(toolEntries(prompt)).toEqual(["read", "bash"]);
		expect(prompt).not.toContain("oldText");
		expect(prompt).not.toContain("overwrite");
	});

	it("项目规则原文保留，并标明来源", () => {
		const prompt = buildSystemPrompt({ ...baseInput, projectRules: rules });
		expect(prompt).toContain(`<project_rules source="AGENTS.md">\n${rules}\n</project_rules>`);
		expect(prompt.endsWith("</project_rules>")).toBe(true);
	});

	it("项目规则为空时省略整段", () => {
		for (const projectRules of [null, "", "  \n"]) {
			expect(buildSystemPrompt({ ...baseInput, projectRules })).not.toContain("project_rules");
		}
	});

	it("Git Bash 下给出 POSIX 形式的工作区路径", () => {
		const prompt = buildSystemPrompt(baseInput);
		expect(prompt).toContain("E:/Code/Demo");
		expect(prompt).toContain("/e/Code/Demo");
		expect(prompt).not.toContain("\\");
	});

	it("POSIX 平台只给出原路径", () => {
		const prompt = buildSystemPrompt({ ...baseInput, platform: "linux", shell: "bash", workspaceRoot: "/home/u/demo" });
		expect(prompt).toContain("/home/u/demo");
		expect(prompt).toContain("linux");
		expect(prompt).not.toContain("Git Bash");
	});

	it("不含凭证、环境变量值和时间信息，不读取时钟或生成随机 ID", () => {
		vi.stubEnv("DEEPSEEK_API_KEY", "sk-sentinel-123");
		const now = vi.spyOn(Date, "now");
		const prompt = buildSystemPrompt({ ...baseInput, projectRules: rules });
		expect(prompt).not.toContain("sk-sentinel-123");
		expect(prompt).not.toMatch(/\d{4}-\d{2}-\d{2}/);
		expect(now).not.toHaveBeenCalled();
		expect(randomUUID).not.toHaveBeenCalled();
	});

	it("统一使用 LF，正文长度受控", () => {
		const prompt = buildSystemPrompt(baseInput);
		expect(prompt).not.toContain("\r");
		expect(prompt.length).toBeLessThan(2500);
	});

	it("未知工具名或空工具列表以 config_error 拒绝", () => {
		expect(() => buildSystemPrompt({ ...baseInput, toolNames: ["read", "grep"] })).toThrow(
			expect.objectContaining({ code: "config_error", details: { toolName: "grep" } }),
		);
		expect(() => buildSystemPrompt({ ...baseInput, toolNames: [] })).toThrow(
			expect.objectContaining({ code: "config_error" }),
		);
		expect(() => buildSystemPrompt({ ...baseInput, toolNames: ["read", "read"] })).toThrow(
			expect.objectContaining({ code: "config_error" }),
		);
	});
});

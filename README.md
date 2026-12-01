# FishCode

FishCode 是使用 TypeScript 和 Node.js 自主实现的单 Agent 编码 CLI。完整规格和任务见 [Plan.md](Plan.md)。

通过 `FishCode` 可以启动 DeepSeek 编码任务，在运行中补充要求，或打开历史会话接着做。各阶段完成情况与验收记录见 [Progress.md](Progress.md)。

## 环境

- Node.js >=22.19.0，使用原生 TypeScript 类型擦除，无需构建产物。
- npm；直接依赖固定精确版本，提交时应包含 `package-lock.json`。
- Bash 工具使用 Linux、WSL 或 macOS 的 Bash，或 Windows 上的 Git Bash。可通过 `FISHCODE_BASH_PATH` 指定可执行文件。

M6-C 的离线验收环境为 Windows、Node v24.14.0、npm 11.11.0 和 Git Bash。Node 22 与原生 POSIX 环境仍待实测。会话支持进程间先后打开，同一会话的并发写入限于一个 FishCode 进程。

## 安装与检查

PowerShell：

```powershell
Set-Location E:\Code\FishCode
npm ci --ignore-scripts
npm ls --depth=0
npm run check
npm install --global --offline --ignore-scripts (Get-Location).Path
```

Bash / WSL（替换为本机项目路径）：

```bash
cd /mnt/e/Code/FishCode
npm ci --ignore-scripts
npm ls --depth=0
npm run check
npm install --global --offline --ignore-scripts "$PWD"
```

首次建立依赖或明确更新依赖时使用 `npm install --ignore-scripts`。若本机 npm 被设置为离线模式，联网安装时显式加 `--offline=false`。不运行依赖生命周期脚本。

`npm run check` 执行 Biome 和 `tsc --noEmit`。源码、离线测试和 Vitest 配置均纳入类型检查。

配置、会话和 CLI 离线验证使用临时目录、脚本模型和本机 SSE 服务。

```powershell
node node_modules/vitest/dist/cli.js --run test/config test/session test/cli
npm run check
```

不使用 `npm test` 或 `npm run build`。`.gitattributes` 将 TypeScript/JSON 工作区换行固定为 LF，避免 Windows 检出后的 CRLF 导致格式检查失败。

## 启动与交互

链接完成后，PowerShell 可用 `Get-Command FishCode` 检查入口，Bash 可用 `command -v FishCode`。若找不到命令，把全局 npm 前缀加入 Windows 的 `PATH`，或把该前缀的 `bin` 目录加入原生 POSIX 的 `PATH`。用 `npm prefix -g` 查看前缀。

~~~powershell
FishCode --workspace 'E:\Code\my-project'
FishCode --workspace 'E:\Code\my-project' --session '<会话ID>' --prompt '检查测试状态'
~~~

~~~bash
FishCode --workspace /path/to/my-project
FishCode --workspace /path/to/my-project --session '<会话ID>' --prompt '检查测试状态'
~~~

省略 `--workspace` 时使用当前目录。交互启动会先显示当前工作区的历史会话，可输入会话编号或 ID 打开，输入 `0` 新建会话。没有历史会话时直接新建。`--session` 直接打开指定会话。使用 `--prompt` 或管道输入时，省略 `--session` 会直接新建会话。

任务运行时输入普通文本可补充要求，停止或收尾时输入先留作当前终端的草稿，可在空闲后重发。

- `/cancel` 结束本次任务，等工具收尾和会话保存后回到输入界面。已经发生的文件改动保留。
- `/resume` 选择当前工作区的历史会话，恢复后等待输入。
- `/context` 在空闲时查看当前会话。优先显示最近一次主请求的 API 用量，缺少用量时显示本地估算。两种情况都显示预计剩余 token 和占可用输入预算的百分比。
- `/continue` 续接当前会话里最近的待续接任务，核查结果未知的文件操作，再应用原任务留下的补充。
- `/exit` 退出程序。若任务正在运行，先取消并等清理、保存和最终状态输出。

运行时按 `Ctrl+C` 取消当前任务，空闲时按下则退出。单条任务的退出码为 `0` 正常结束、`1` 运行失败、`2` 配置或参数错误、`3` 触发运行限制、`130` 用户取消。`0` 表示 AgentLoop 正常结束。

## 配置

FishCode 启动时读取 `FISHCODE_HOME` 下的 `settings.json` 和 `.env`，状态根默认为用户目录下的 `.fishcode`。进程环境变量优先，其次是 `.env`、`settings.json` 和默认值。若要更改状态根，请在启动前设置环境变量 `FISHCODE_HOME`。配置文件支持 `model`、`tools`、`run`、`context` 四组，可声明 `schemaVersion: 1`。

API Key 通过环境变量 `DEEPSEEK_API_KEY` 或状态目录里的 `.env` 提供。FishCode 按模型选用内置的上下文窗口。使用窗口不同的代理服务时，可通过 `DEEPSEEK_CONTEXT_WINDOW` 或 `settings.json` 的 `model.contextWindow` 覆盖默认值。[配置示例](.env.example) · [DeepSeek 模型元数据](https://api-docs.deepseek.com/api/list-models/)

首次交互启动时，如果没有 `.env` 且环境变量未提供 Key，FishCode 会提示输入 Key，用 `*` 显示输入，并引导创建 `.env`。Key 以明文保存在用户的 `.fishcode` 目录，之后从其他项目启动会复用这份配置。按 `Ctrl+C` 可以取消。已有 `.env` 缺 Key 时，按提示编辑该文件。`--prompt` 和非交互启动通过环境变量或已有 `.env` 获取配置。

默认使用 `deepseek-flash`，开启思考且强度为 `high`。可用 `DEEPSEEK_BASE_URL`、`DEEPSEEK_MODEL`、`DEEPSEEK_THINKING`、`DEEPSEEK_REASONING_EFFORT` 和 `DEEPSEEK_MAX_OUTPUT_TOKENS` 覆盖。工具所用 Bash 路径可在 PowerShell 配置 `$env:FISHCODE_BASH_PATH = 'C:\Program Files\Git\bin\bash.exe'`，在 Bash 配置 `export FISHCODE_BASH_PATH=/usr/bin/bash`。

## 工具注册与调用

`src/tool-runtime/registry.ts` 导出 `ToolRegistry`：通过 `register()` 注册带 TypeBox Schema 的工具，注册时编译校验器；`getModelTools()` 返回可传入模型请求的声明，不含执行函数。

`src/tool-runtime/prepare-call.ts` 导出 `runToolCall(registry, call, context, hooks?)`。参数准备与执行也可分别调用 `prepareToolCall()` 和 `executePreparedToolCall()`，供批量调度复用。前置钩子返回 `{ allowed: true }` 或 `{ allowed: false, reason }`，后置钩子接收完整结果；两者均可异步执行。

参数错误和明确拒绝返回 `error/none`，不执行工具；声明 readOnly 的工具抛出异常返回 `error/none`，其他工具未报告结果的执行异常返回 `unknown/unknown`。钩子异常抛出 `ToolPipelineError`，其 `result` 保留真实执行事实，调用方应停止后续派发并记录该结果。取消信号在执行前检查，已启动操作等待工具自行清理，不自动重试或提前冒充已终止。

`src/tool-runtime/execute-batch.ts` 导出 `executeBatch(registry, calls, context, options?)`，选项为 mode、maxConcurrency、hooks 和 onEvent。默认 parallel、并发上限 4；任一工具声明 sequential 时整批串行。返回 `{ outcomes, error }`：outcomes 始终按输入顺序排列；error 只保存首次导致停止派发的错误，普通工具失败仅在各自结果中记录。

正常批次先准备全部参数并发布准备错误，随后按管线完成顺序发送 tool_end；未启动项在收尾时补齐事件。配置非法或重复调用 ID 会在派发前整体拒绝，返回 not_started 结果，不发送工具事件。onEvent 接收快照，异步回调在批次返回前完成；回调异常属于基础设施失败，界面等非关键观察者应由上层隔离。

取消、未知副作用或基础设施错误会停止新派发，并等待已启动操作清理。只有调用方取消会通过信号通知已启动的工具和钩子；未知副作用、钩子或观察者失败不中止其他正在运行的调用，后置钩子拿到的信号也不会因批次内部停止而中止。工具自己上报的 cancelled、internal_error 等（副作用已知）只记录在该调用结果中，不停止整批。工具报告未知副作用后立即停止派发，不等待异步后置钩子完成才停止。事件的会话信息、运行信息及 seq 由后续统一事件发布器补充。

## 共享协议

`src/shared/` 是消息、工具、Run、事件、上下文、会话和错误的唯一协议来源，字段与 Plan.md 第 5.2 节一致。

- Message 通过 role、AgentEvent 和 SessionEntry 通过 type 区分具体结构。
- 工具参数保留原始 `argumentsJson`，校验后使用 `arguments`；执行管线补齐工具结果的调用标识及时间。
- 工具结果分别记录执行状态和副作用状态；未知用量使用 null，不填零。
- 保留助手消息的 `reasoningContent`，后续由适配器转换为 DeepSeek 的 `reasoning_content`。
- 单次 Run 的结束原因、模型停止原因与命令验证结果分别记录；正常停止不等于任务验证成功。
- Run 总时长在检查点判断。

离线测试通过 `ScriptedModel`、`FakeClock`、`InMemoryHistory` 或本地传输验证。模型接口位于 `src/model/types.ts`，消息适配位于 `deepseek-adapter.ts`，流式累积和请求控制位于 `deepseek-client.ts`。

## 依赖与 SDK 核对记录

2026-10-28 核对 npm 发布元数据并以 `--ignore-scripts` 安装以下版本，未替换计划候选值：

| 依赖 | 精确版本 | 声明的 Node 要求 |
|---|---|---|
| openai | 7.19.0 | >=22.0.0 |
| typebox | 1.3.27 | 未声明 engines；本机导入与类型检查通过 |
| diff | 8.0.4 | >=0.3.1 |
| typescript | 7.0.2 | >=16.20.0 |
| vitest | 4.1.12 | ^20.0.0 或 ^22.0.0 或 >=24.0.0 |
| @types/node | 22.19.19 | 类型包，未声明 engines |
| @biomejs/biome | 2.3.5 | >=14.21.3 |

安装后的 OpenAI SDK 声明核对结果：

- `client.d.ts` 的 ClientOptions 支持 fetch 注入、timeout 和 maxRetries；SDK 默认重试次数为 2，M1 要显式关闭 SDK 重试。
- `internal/request-options.d.ts` 支持请求级 signal、timeout、maxRetries。
- `resources/chat/completions/completions.d.ts` 支持非流式与流式重载，流式片段包括 choice index、tool index 及增量参数。
- 助手消息和流式 delta 未声明 `reasoning_content`，M1 必须通过显式扩展类型和边界校验保留它，不删除思考能力。
- TypeBox 实际导出 `Static`、`TSchema`，`typebox/compile` 导出 `Compile`；F0 只使用类型，不实现工具参数校验。

直接依赖未声明安装生命周期脚本。锁文件包含仅适用于 macOS 的可选间接依赖 `fsevents@2.3.3`，其安装脚本未运行；本次安装始终使用 `--ignore-scripts`。

## F0 验收记录

2026-10-28 在上述 Windows 环境完成以下验收：

- `npm ls --depth=0`：七个直接依赖均为上表精确版本。
- `npm run check`：退出码 0，Biome 检查 13 个文件，TypeScript 通过，无错误、警告或提示。
- 临时字段类型核对：19 组共享协议字段和 14 类事件 payload 字段与 Plan.md 完全一致，独立 TypeScript 检查通过。
- 临时入口验收：声明模块可直接由 Node 导入；`loadConfig` 不访问传入的环境变量，使用不存在的配置路径仍按约定拒绝，没有创建文件；默认常量及示例变量核对通过。
- Git 忽略规则：凭证示例之外的环境文件、状态目录、会话、日志及 node_modules 被忽略，`.env.example` 保留可见。
- 独立只读审查未发现需修复的问题。临时验收脚本不作为项目行为测试保留；配置行为测试和四个助手仍未创建。

## 模块一验收记录

2026-10-29 在 Windows、Node v24.14.0、npm 11.11.0 上完成离线验收：

- 指定模型测试：2 个文件、64 项通过（适配器 24 项、客户端 40 项），使用实际 SDK 与本地注入响应。
- `npm run check`：Biome 检查 18 个文件，TypeScript 通过，无错误、警告或提示。
- 回调收尾取消、未返回的异步观察者、异常终止块仍携带用量等边界先由 4 项回归测试确认失败，再修复并通过完整模块测试。
- `.fishcode/deepseek-smoke.ts` 由下方示例准备，已单独通过 TypeScript 检查，未执行真实请求；该文件被 Git 忽略，不进入默认测试。
- loadConfig、配置行为测试和四个通用测试助手保持未实现；未执行真实 DeepSeek 请求、构建或 Git 提交。真实模型可用性与强度效果仍未验收。

## 运行状态与复用来源

`npm start` 预留为 `node src/cli/main.ts`。CLI 文件在 M6 创建，当前执行该命令会失败，不作为 F0 验收内容。

模块一使用调用方传入的连接配置，通过 OpenAI SDK 发起唯一的 Chat Completions 流式请求。generate 返回完整结果，onEvent 提供 model_delta/model_end；失败抛出 ModelRequestError，partial 仅用于诊断和展示，不含可执行工具调用。finishReason=length 表示截断，不能记为正常完成。

离线验收不能证明真实 DeepSeek 的可用性、模型权限或思考强度效果。真实模型、Bash 进程、文件工具、会话恢复和业务任务成功率仍未验收。

Pi（[earendil-works/pi](https://github.com/earendil-works/pi)）用于架构和行为参考，FishCode 未导入 Pi 运行时，也未复制其源码。模块一复用 OpenAI SDK 的 HTTP/SSE 与 Node.js 取消能力，自主实现 DeepSeek 字段适配、流式累积和结果边界；M2-A 复用 TypeBox 编译与校验能力，自主实现工具注册和调用管线；diff 差异生成留待后续工具模块。

## 添加真实 API 并手动测试

以下步骤由用户显式执行，每次运行只发起一次真实请求并产生相应 API 用量。开发与离线测试过程未执行这些请求。当前 CLI 和 loadConfig 尚未实现，因此直接使用公开客户端进行测试。

1. 在 [DeepSeek 控制台](https://platform.deepseek.com/) 创建 API Key，确认账户可用额度。
2. 本地已准备被 Git 忽略的 `.fishcode/deepseek-smoke.ts`，可直接使用。若在其他检出中测试，先创建 `.fishcode` 目录并将下列代码保存为同名文件。脚本只读运行时环境变量，不调用 loadConfig；密钥不写入代码。

```typescript
import { randomUUID } from "node:crypto";
import { DeepSeekClient } from "../src/model/deepseek-client.ts";
import { ModelRequestError } from "../src/model/types.ts";

const model = process.env.DEEPSEEK_MODEL ?? "deepseek-flash";
const thinking = process.env.DEEPSEEK_THINKING ?? "disabled";
const reasoningEffort = process.env.DEEPSEEK_REASONING_EFFORT ?? "high";
if (model !== "deepseek-flash" && model !== "deepseek-v4-pro") throw new Error("Invalid model");
if (thinking !== "enabled" && thinking !== "disabled") throw new Error("Invalid thinking mode");
if (reasoningEffort !== "low" && reasoningEffort !== "high" && reasoningEffort !== "max") throw new Error("Invalid effort");

const controller = new AbortController();
const cancel = () => controller.abort();
process.once("SIGINT", cancel);
const deltas = { content: 0, reasoningContent: 0 };
try {
  const client = new DeepSeekClient({ apiKey: process.env.DEEPSEEK_API_KEY ?? "" });
  const result = await client.generate({
    requestId: randomUUID(), model, thinking, reasoningEffort,
    // Omitted by default: the client then uses the official per-mode default (8K / 64K / 128K).
    ...(process.env.DEEPSEEK_MAX_OUTPUT_TOKENS
      ? { maxOutputTokens: Number(process.env.DEEPSEEK_MAX_OUTPUT_TOKENS) } : {}),
    messages: [{
      messageId: randomUUID(), role: "user", content: "计算 37 × 49，最终答案只写数字。",
      createdAt: new Date().toISOString(),
    }],
  }, {
    signal: controller.signal,
    onEvent(event) {
      if (event.type === "model_delta" && event.payload.channel !== "argumentsJson") {
        deltas[event.payload.channel] += 1;
        process.stdout.write(`[${event.payload.channel}] ${event.payload.text}\n`);
      }
    },
  });
  console.log(JSON.stringify({ model, thinking, reasoningEffort, deltas,
    answer: result.message.content, finishReason: result.finishReason,
    usage: result.usage, usageIncomplete: result.usageIncomplete }, null, 2));
} catch (error) {
  if (error instanceof ModelRequestError) {
    console.error({ code: error.code, message: error.message, details: error.details,
      finishReason: error.partial?.finishReason, usage: error.partial?.usage });
  } else console.error("Manual test failed");
  process.exitCode = 1;
} finally {
  process.off("SIGINT", cancel);
}
```

3. 在 PowerShell 中输入密钥并先测试 Flash 非思考模式；输入不会显示，也不把密钥字面量写入命令历史：

```powershell
Set-Location E:\Code\FishCode
New-Item -ItemType Directory -Force .fishcode | Out-Null
$deepSeekKey = Read-Host 'DeepSeek API Key' -AsSecureString
$env:DEEPSEEK_API_KEY = [System.Net.NetworkCredential]::new('', $deepSeekKey).Password
$env:DEEPSEEK_MODEL = 'deepseek-flash'
$env:DEEPSEEK_THINKING = 'disabled'
$env:DEEPSEEK_REASONING_EFFORT = 'high'
node .fishcode/deepseek-smoke.ts
```

4. 确认出现 content 增量、answer 为 1813、finishReason 为 stop，并记录实际 usage。再设置 DEEPSEEK_THINKING=enabled，分别将 DEEPSEEK_REASONING_EFFORT 改为 low/high/max，每种状态独立运行同一命令。最后将 DEEPSEEK_MODEL 改为 deepseek-v4-pro，分别验证关闭思考和三档强度。短响应可能只有一个增量，不要求固定片段数量。
5. 开启思考时核查 reasoningContent 增量；按 Ctrl+C 验证主动取消。若错误码为 output_truncated（finishReason=length），说明输出上限耗尽；未设置 DEEPSEEK_MAX_OUTPUT_TOKENS 时已使用官方默认值，可显式调高（最大 393216）后重新运行。若错误码为 timeout，details.timeoutKind 区分首字超时（first_chunk）与流空闲超时（stream_idle）。401 核对 Key，402 核对额度，429 稍后手动重试；客户端不会自动重发。
6. 结束后执行 `Remove-Item Env:DEEPSEEK_API_KEY` 清除当前终端变量。记录所测模型、模式、强度、结束原因和实际用量；未运行的组合列为未验收。

### 手动验证 M5-C 摘要

在仓库根目录运行下列命令，按提示输入 DeepSeek API Key。脚本用固定合成历史发送一次真实摘要请求，打印摘要、输入预算和实际 usage。默认模型是 `deepseek-flash`，可用 `DEEPSEEK_MODEL` 切换到 `deepseek-v4-pro`。

```powershell
pwsh -NoProfile -File .\test\live\run-compactor-smoke.ps1
```

脚本校验摘要结构、命令 `npm run check` 和错误标识 `ERR_CHECKPOINT_MISSING`。查看结果是否同时保留公开接口约束和未完成的修复任务。此脚本独立于默认离线测试运行。

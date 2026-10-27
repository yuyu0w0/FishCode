# FishCode

FishCode 是使用 TypeScript 和 Node.js 自主实现的单 Agent 编码 CLI。完整规格和任务见 [Plan.md](Plan.md)。

当前完成 F0：工程配置、共享协议类型、默认常量和 `loadConfig` 入口。配置读取与校验、模型客户端、四工具、AgentLoop、上下文压缩、会话存储和 CLI 尚未实现。

## 环境

- Node.js >=22.19.0，使用原生 TypeScript 类型擦除，无需构建产物。
- npm；直接依赖固定精确版本，提交时应包含 `package-lock.json`。
- 后续 Bash 工具需要 Linux/WSL 的 Bash，或 Windows 上显式配置的 Git Bash。F0 检查无需 Bash，不自动安装或切换 shell。

当前验收环境为 Windows、Node v24.14.0、npm 11.11.0；未在 Node 22 或其他操作系统执行验收。

## 安装与检查

PowerShell：

```powershell
Set-Location E:\Code\FishCode
npm ci --ignore-scripts
npm ls --depth=0
npm run check
```

Bash / WSL（替换为本机项目路径）：

```bash
cd /mnt/e/Code/FishCode
npm ci --ignore-scripts
npm ls --depth=0
npm run check
```

首次建立依赖或明确更新依赖时使用 `npm install --ignore-scripts`。若本机 npm 被设置为离线模式，联网安装时显式加 `--offline=false`。不运行依赖生命周期脚本。

`npm run check` 执行 Biome 和 `tsc --noEmit`。源码、未来的测试和 Vitest 配置都纳入类型检查。Vitest 仅配置本地模块/集成测试范围，排除 `.live.test.ts` 和 `.e2e.test.ts`；后续测试必须显式选择文件，不接入真实模型。

F0 没有行为测试文件，不运行空 Vitest，也不把“没有测试”记为测试通过。不使用 `npm test` 或 `npm run build`。

## 配置入口与后续配置设计

`src/config/load-config.ts` 仅导出 `loadConfig(env, configPath?)`，返回类型为 `Promise<ResolvedConfig>`。导入不读取环境变量或文件、不创建目录，也不发起网络请求。当前任何调用都拒绝，错误字段如下：

| 字段 | 当前值 |
|---|---|
| code | config_not_implemented |
| message | 配置读取与校验尚未实现 |
| retryable | false |
| details | null |

此入口不会返回默认配置冒充加载成功。默认常量位于 `src/config/defaults.ts`，分为 `MODEL_DEFAULTS`、`TOOLS_DEFAULTS`、`RUN_DEFAULTS`、`CONTEXT_DEFAULTS`；状态目录名称为 `.fishcode`。API Key、模型名称和上下文窗口没有默认值。

后续配置按以下四组组织；目前只定义类型和常量：

| 分组 | 字段 |
|---|---|
| model | apiKey、baseURL、model、contextWindow、maxOutputTokens、requestTimeoutMs、maxRetries、retryBaseDelayMs、retryMaxDelayMs、retryJitterMaxMs、thinking、reasoningEffort |
| tools | maxConcurrency、readDefaultLines、readMaxOutputBytes、bashDefaultTimeoutMs、bashMaxTimeoutMs、bashPath |
| run | maxTurns、maxToolCalls、maxDurationMs |
| context | contextSafetyMarginTokens、keepRecentTokens、summaryMaxOutputTokens、maxSummaryCallsPerPrepare |

规划中的配置文件为 `<FISHCODE_HOME>/settings.json`，环境变量优先于文件，文件优先于默认值。`model.apiKey` 只属于内存配置，禁止写入 settings.json、会话和日志。文件读取、优先级合并、版本、凭证和预算校验留待后续配置任务实现。

[.env.example](.env.example) 包含七个规划变量，与配置字段对应如下。所有占位值都必须替换；本阶段不会自动读取 `.env` 或应用环境变量。

| 环境变量 | 规划用途 |
|---|---|
| DEEPSEEK_API_KEY | model.apiKey，只允许环境变量或启动时显式加载的 .env |
| DEEPSEEK_BASE_URL | model.baseURL |
| DEEPSEEK_MODEL | model.model，核对当前模型名称 |
| DEEPSEEK_CONTEXT_WINDOW | model.contextWindow，核对模型实际窗口 |
| DEEPSEEK_MAX_OUTPUT_TOKENS | model.maxOutputTokens |
| FISHCODE_HOME | 状态目录与 settings.json 位置；未指定时规划为用户目录下的 .fishcode |
| FISHCODE_BASH_PATH | tools.bashPath，Windows 显式指定 Git Bash 可执行文件 |

后续 CLI 完成且配置行为实现后，可在 PowerShell 设置 `$env:FISHCODE_BASH_PATH = 'C:\Program Files\Git\bin\bash.exe'`，在 Bash 设置 `export FISHCODE_BASH_PATH=/usr/bin/bash`，再按启动说明运行。示例路径需按本机安装位置调整。

## 共享协议

`src/shared/` 是消息、工具、Run、事件、上下文、会话和错误的唯一协议来源，字段与 Plan.md 第 5.2 节一致。

- Message 通过 role、AgentEvent 和 SessionEntry 通过 type 区分具体结构。
- 工具参数保留原始 `argumentsJson`，校验后使用 `arguments`；执行管线补齐工具结果的调用标识及时间。
- 工具结果分别记录执行状态和副作用状态；未知用量使用 null，不填零。
- 保留助手消息的 `reasoningContent`，后续由适配器转换为 DeepSeek 的 `reasoning_content`。
- 单次 Run 的结束原因、模型停止原因与命令验证结果分别记录；正常停止不等于任务验证成功。
- 时钟、事件接收、上下文准备和历史/会话存储仅有接口声明；Run 总时长只在检查点判断。

`ScriptedModel`、`FakeTransport`、`FakeClock`、`InMemoryHistory` 和配置行为测试均未创建，后续归属见 Plan.md 第 5.6 节。`src/model/types.ts` 也留在 M1。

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

## 运行状态与复用来源

`npm start` 预留为 `node src/cli/main.ts`。CLI 文件在 M6 创建，当前执行该命令会失败，不作为 F0 验收内容。

本阶段只核验依赖安装、静态检查、协议字段及配置入口骨架；未验证真实 DeepSeek、Bash 进程、文件工具、会话恢复或业务任务成功率。

Pi（[earendil-works/pi](https://github.com/earendil-works/pi)）用于架构和行为参考，FishCode 未导入 Pi 运行时，也未复制其源码。复用边界为 OpenAI SDK 通信、TypeBox schema、diff 差异生成和 Node.js 内置 API；F0 尚未实现这些运行逻辑。

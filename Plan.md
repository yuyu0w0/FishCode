# FishCode Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: 实施时使用 superpowers:executing-plans 按任务顺序推进；用户明确选择子代理执行时，再使用 superpowers:subagent-driven-development。步骤使用 - [ ] 跟踪。未经用户要求，不提交 Git。
>
> 项目根目录：E:/Code/FishCode。本文件只记录设计规格与待完成计划；各阶段完成情况、验收证据和执行记录统一见 [Progress.md](Progress.md)。

**Goal:** 参考 Pi，自主实现一个可以在真实仓库中读取代码、执行 Bash、编辑与写入文件的单 Agent Coding Agent，深入掌握 Agent loop、工具调度与上下文管理。

**Architecture:** 采用 TypeScript + Node.js 的单进程 CLI。模型接入仅使用 DeepSeek API，通过兼容 SDK 和自写客户端调用；工具由 Map 注册表、统一调用管线和带并发上限的执行器管理；AgentLoop 负责多轮推进，ContextManager 负责预算与压缩，SessionManager 负责历史持久化与恢复。

**Tech Stack:** Node.js、TypeScript、npm、openai 兼容 SDK、TypeBox、Node.js 文件和进程 API、diff、Vitest、Biome、JSONL。首版无需 Web 服务、数据库或独立模型网关。

**Spec:** 第 1—5 节为独立可读的设计规格，第 6—12 节为任务与验收计划；实施不应依赖未记录的聊天背景。

## 1. 目标、已确认决策与范围

### 1.1 已确认的模块

| 模块 | 已确定的实现目标 |
|---|---|
| 一：模型客户端 | 单一 DeepSeek Chat Completions 接入，支持 Flash/Pro、思考开关与强度、流式、取消、首字超时与流空闲超时；初版关闭自动重试 |
| 二：工具运行时 | Map 注册表、统一调用管线、支持并发上限的批量执行器；TypeBox 校验参数 |
| 三：内置工具 | 仅暴露 read、bash、edit、write；目录查看、文件查找、内容搜索通过 bash 完成 |
| 四：AgentLoop | 系统提示词、单 Agent 多轮循环、消息完整性、检查点限制、主动取消、steer、统一事件与最终结果 |

### 1.2 根据讨论纳入的设计

- 模块五采用“完整历史 + 结构化滚动摘要 + 近期完整消息”的上下文管理方案。
- 模块六尚未单独展开设计，本计划采用建议默认值：本地 JSONL 会话存储 + 行式 CLI，可在实施前调整。
- 不依赖 pi-ai、pi-agent-core、pi-coding-agent 作为运行时；Pi 作为源码和行为参考。
- 优先复用 SDK、TypeBox、Node.js API 和差异生成库；循环、工具行为、预算和压缩策略自己实现。
- 首版提供 CLI 编码闭环。后续 React + Fastify/SSE 工作台复用同一运行时，不纳入首版文件和验收。
- 未来让 FishCode 开发完整前后端项目；本次先验证它能可靠完成真实仓库中的单项修改。

### 1.3 首版不纳入的能力

- 多 Agent、follow_up 队列、多厂商路由、向量数据库、MCP、会话树与分支摘要。
- 按 Run 截止时间设置定时器并主动终止；Run 总时长仅在检查点判断。
- 自动重放恢复前结果不明的修改操作、自动提交或推送 Git。
- 长驻开发服务的后台进程管理和浏览器交互工具；以后作为明确扩展实施。

## 2. 全局约束

- 项目代码只写入 FishCode；不修改 Pi 等参考仓库。
- Node.js 最低版本为 22.19.0，ESM，顶层 import，TypeScript strict。
- 使用可擦除 TypeScript 语法；不使用 enum、参数属性、namespace 或动态 import。
- 不使用 any；外部响应先作为 unknown 解析，经过校验后再使用。
- 运行时只注册 read、bash、edit、write 四个模型可见工具。
- 同一会话只允许一个活动 Run。空闲输入启动 Run，运行中的普通输入加入 steer。
- 不实现 follow_up。steer 在安全检查点应用，不启动第二个并行 Run。
- 不创建 Run 到期中止计时器。模型客户端的首字超时与流空闲超时、Bash 工具超时和用户主动取消仍有效。
- 初版关闭模型自动重试，每次 generate 最多发起一次请求；后续若增加重试，只能重试当前请求，绝不自动重放整个循环或已执行的工具。
- 原始历史与实际发送给模型的上下文分开；压缩不删除原始记录。
- 模型正常停止、命令退出成功和业务任务完成分别记录。
- 依赖使用精确版本和 package-lock.json；安装使用 npm install --ignore-scripts，干净安装使用 npm ci --ignore-scripts。
- 不添加依赖生命周期脚本，不自动安装系统 Bash 或执行包安装脚本。
- 不运行 npm run build 或 npm test；本计划使用明确范围的检查和测试命令。
- 默认测试无真实 API 调用；真实 DeepSeek 验收必须显式启用并记录消耗。
- 涉及复制 Pi 源码时保留对应许可和归属；自主实现与直接复用分别说明。

## 3. 技术栈与复用边界

| 用途 | 技术选择 | 复用与自主实现边界 |
|---|---|---|
| 运行时 | Node.js >=22.19.0，原生运行 .ts | 复用文件、进程、流、readline、AbortController、crypto |
| 语言 | TypeScript strict，NodeNext，noEmit | 类型、领域协议与实现自己维护 |
| 包管理 | npm + 精确版本 + lockfile | 首版单 package，避免过早拆 monorepo |
| 模型通信 | openai npm 包，baseURL 指向 DeepSeek | 复用 HTTP/SSE；自己实现 DeepSeek 字段适配、聚合与策略 |
| 工具 Schema | typebox | 复用 schema 与 Compile；注册和执行管线自己实现 |
| 差异输出 | diff | 复用差异格式生成；匹配规则和文件提交自己实现 |
| 会话 | UTF-8 JSONL | 自己实现追加、恢复、检查点和版本校验 |
| 测试 | Vitest | 模拟客户端、传输、时钟与工具；集成测试用临时目录 |
| 检查 | Biome + tsc --noEmit | 格式、静态检查、类型检查 |
| 命令环境 | Bash | Linux/WSL，或 Windows 上显式配置的 Git Bash |

精确版本：openai 7.19.0、typebox 1.3.27、diff 8.0.4、vitest 4.1.12、typescript 7.0.2、@types/node 22.19.19、@biomejs/biome 2.3.5。任何替换必须同步更新本表和锁文件，并在 Progress.md 记录核对结果。

SDK 的 DeepSeek 扩展字段不能靠猜测：以安装后的实际声明为准，适配器显式保留 reasoning_content。不要为迁就类型而删除思考模式或工具功能。

### 3.1 默认配置

以下数值中，标注“官方”的取自 DeepSeek Chat Completions 文档（2026-10-29 核对）；其余为本计划建议值，不是用户确认的性能指标，也不是 Pi 或 DeepSeek 的固定限制。

| 配置 | 默认值或要求 |
|---|---|
| DeepSeek baseURL | https://api.deepseek.com |
| model | 默认 deepseek-flash；可选 deepseek-flash、deepseek-v4-pro（官方名称） |
| contextWindow | 按模型从内置元数据读取。官方 `deepseek-flash` 和 `deepseek-v4-pro` 都是 1048576 token，自定义服务可以覆盖。 [DeepSeek 模型列表](https://api-docs.deepseek.com/api/list-models/) |
| maxOutputTokens | 默认不配置，按官方默认值随模式取值：thinking=disabled 为 8192；enabled 且 low/high 为 65536；enabled 且 max 为 131072。显式配置时覆盖全部模式，取值须为 1—393216（官方上限）的整数，并满足 contextWindow 预算 |
| firstChunkTimeoutMs | 120000；首字超时，从发起请求到收到第一个流式分片的最长等待 |
| streamIdleTimeoutMs | 60000；流空闲超时，相邻两个流式分片之间的最长间隔 |
| maxRetries | 0；SDK 与客户端均不自动重试 |
| retryBaseDelayMs / retryMaxDelayMs | 1000 / 10000；初版不使用退避字段或抖动，有限重试留待后续增强 |
| thinking | 默认 enabled；可选 enabled、disabled |
| reasoningEffort | 默认 high；可选 low、high、max；关闭思考时不发送。官方另有 none（等价关闭思考），本项目统一用 thinking=disabled 表达，不发送 none |
| maxConcurrency | 4 |
| read 默认行数 / 输出字节上限 | 200 / 32768；实际值可配置 |
| bash 默认超时 / 最大允许超时 | 120000 / 600000 ms |
| maxTurns / maxToolCalls | 30 / 100 |
| maxDurationMs | 600000，只在检查点判断 |
| contextSafetyMarginTokens | 2048 |
| keepRecentTokens / summaryMaxOutputTokens | 20000 / 2048；按可用预算校验 |
| maxSummaryCallsPerPrepare | 预留字段。当前每次压缩最多发起一次摘要请求 |
| 状态目录 | 用户目录下 .fishcode，可由 FISHCODE_HOME 覆盖 |

不设置覆盖整个流的总请求超时：长推理只要持续产生分片就不会被客户端中止；两个超时都必须真正中止传输。思考模式下输出预留较大，主请求输入预算按本次请求实际使用的 maxOutputTokens 计算（见 M5-T）。

环境变量优先于用户配置。API Key 仅通过环境变量或启动时显式加载的 .env 提供；禁止写入会话、日志和示例文件。摘要调用使用同一 DeepSeek 模型、无工具声明、显式关闭思考；属于独立请求用途，不是模型路由。

用户配置文件为 <FISHCODE_HOME>/settings.json。配置分为 model、tools、run、context 四组；环境变量至少映射 DEEPSEEK_API_KEY、DEEPSEEK_BASE_URL、DEEPSEEK_MODEL、DEEPSEEK_CONTEXT_WINDOW、DEEPSEEK_MAX_OUTPUT_TOKENS、FISHCODE_HOME、FISHCODE_BASH_PATH。配置示例必须与 load-config.ts 的实际字段一致。

## 4. 整体代码框架

下列为完整首版蓝图；已完成范围见 Progress.md。测试夹具优先在测试中写入临时目录；稳定文本夹具可保留在 test/fixtures。

~~~text
FishCode/
├─ Plan.md
├─ Progress.md
├─ README.md
├─ package.json
├─ package-lock.json
├─ tsconfig.json
├─ biome.json
├─ vitest.config.ts
├─ .gitignore
├─ .env.example
├─ src/
│  ├─ shared/
│  │  ├─ messages.ts          # 自有消息、工具调用、用量
│  │  ├─ tools.ts             # 工具定义、准备完成的调用、执行结果
│  │  ├─ runs.ts              # Run 状态、限制和最终结果
│  │  ├─ events.ts            # 判别联合事件、EventSink
│  │  ├─ context.ts           # 历史快照、上下文结果、检查点
│  │  ├─ sessions.ts          # HistoryStore / SessionStore 接口
│  │  └─ errors.ts            # 分类错误与停止原因映射
│  ├─ config/
│  │  ├─ defaults.ts
│  │  └─ load-config.ts
│  ├─ model/
│  │  ├─ types.ts             # ModelClient / ModelRequest / ModelResponse
│  │  ├─ deepseek-client.ts    # 单一流式路径、内部累积、取消与超时
│  │  └─ deepseek-adapter.ts   # SDK 数据与自有消息互转
│  ├─ tool-runtime/
│  │  ├─ registry.ts
│  │  ├─ prepare-call.ts
│  │  └─ execute-batch.ts
│  ├─ platform/
│  │  ├─ workspace.ts
│  │  ├─ file-access.ts
│  │  ├─ file-queue.ts
│  │  ├─ process-runner.ts
│  │  ├─ process-tree.ts
│  │  └─ output-limit.ts
│  ├─ tools/
│  │  ├─ read.ts
│  │  ├─ bash.ts
│  │  ├─ edit.ts
│  │  ├─ write.ts
│  │  └─ index.ts
│  ├─ agent/
│  │  ├─ system-prompt.ts     # 系统提示词组装
│  │  ├─ agent-loop.ts
│  │  ├─ run-control.ts
│  │  ├─ steer-inbox.ts
│  │  └─ event-publisher.ts
│  ├─ context/
│  │  ├─ manager.ts
│  │  ├─ token-estimator.ts
│  │  ├─ message-blocks.ts
│  │  ├─ compactor.ts
│  │  └─ summary-prompt.ts
│  ├─ session/
│  │  ├─ jsonl-store.ts
│  │  ├─ session-manager.ts
│  │  └─ recovery.ts
│  └─ cli/
│     ├─ main.ts
│     ├─ commands.ts
│     └─ render.ts
└─ test/
   ├─ fixtures/
   ├─ helpers/
   │  ├─ scripted-model.ts
   │  ├─ fake-clock.ts
   │  └─ in-memory-history.ts
   ├─ config/
   │  └─ load-config.test.ts
   ├─ model/
   │  ├─ adapter.test.ts
   │  └─ deepseek-client.test.ts
   ├─ tool-runtime/
   │  ├─ registry.test.ts
   │  ├─ prepare-call.test.ts
   │  └─ execute-batch.test.ts
   ├─ tools/
   │  ├─ workspace.test.ts
   │  ├─ read.test.ts
   │  ├─ bash.test.ts
   │  ├─ edit.test.ts
   │  └─ write.test.ts
   ├─ agent/
   │  ├─ system-prompt.test.ts
   │  ├─ agent-loop.test.ts
   │  ├─ run-control.test.ts
   │  ├─ steer-inbox.test.ts
   │  └─ events.test.ts
   ├─ context/
   │  ├─ token-estimator.test.ts
   │  ├─ message-blocks.test.ts
   │  ├─ compactor.test.ts
   │  └─ manager.test.ts
   ├─ session/
   │  ├─ jsonl-store.test.ts
   │  ├─ recovery.test.ts
   │  └─ session-manager.test.ts
   ├─ cli/
   │  └─ cli.test.ts
   └─ integration/
      ├─ coding-loop.test.ts
      └─ resume-session.test.ts
~~~

### 4.1 依赖方向与实施顺序

~~~text
共享协议与配置
  → 模块一模型客户端、模块二工具运行时
  → 模块三四个工具
  → 模块四系统提示词与 AgentLoop（先使用原样返回上下文的适配器）
  → 模块五上下文管理
  → 模块六会话与 CLI
  → 确定性端到端验收
~~~

模块只依赖自有接口，不通过动态 import 绕过循环依赖。模块四可用内存 HistoryStore 测试，模块六之后替换为 JSONL 实现。

### 4.2 审查重点

1. 流式参数跨片段、中文字符、混合文本/思考、多工具交错和重复调用 ID：M1 验证完整聚合或拒绝执行。
2. 取消或超时发生在请求建立、等待首字、流式读取、并发队列或实际写入中：M1-R2、M2-B、M3-E/W、M4-C 验证停止派发、等待清理并记录真实副作用。
3. Windows 路径、符号链接、CRLF/BOM 和不唯一原文：M3-F、M3-E 验证范围检查及无误替换。
4. steer 恰好在最终响应、收尾持久化或摘要生成期间到达，且摘要材料自身超过窗口。M4-S、M5-C/I 验证输入接收边界、单次摘要预算与消息完整性。
5. JSONL 尾部半行、版本不兼容和未完成修改的恢复：M6-J、M6-R 验证可诊断恢复与禁止自动重放。

## 5. 共享协议与配置约定

### 5.1 文件归属

| 文件 | 内容 |
|---|---|
| src/shared/messages.ts | Message、ToolCall、TokenUsage |
| src/shared/tools.ts | ToolDefinition、PreparedToolCall、ToolExecutionContext、ToolResult |
| src/shared/runs.ts | RunLimits、RunState、RunResult、SteerMessage、SteerReceipt；可注入时钟接口 |
| src/shared/events.ts | AgentEvent 判别联合、EventSink 接口 |
| src/shared/context.ts | HistorySnapshot、ContextCheckpoint、ContextResult；ContextManager 接口 |
| src/shared/sessions.ts | SessionMetadata、SessionEntry；HistoryStore、SessionStore 接口 |
| src/shared/errors.ts | AppError、ErrorCode、StopReason |
| src/config/defaults.ts | 第 3.1 节默认常量及配置类型 |
| src/config/load-config.ts | loadConfig 唯一入口 |

### 5.2 固定共享协议

统一使用 camelCase；标识统一为 messageId、toolCallId、runId、sessionId。适用但未知的值使用 null，列表无内容时使用空数组；不同 role/type 的适用字段通过判别联合限定。后续模块从共享文件导入，不重复定义或改用 id、name、args 等别名。

| 协议 | 固定字段名 |
|---|---|
| Message | messageId、role、content、reasoningContent、toolCalls、toolCallId、createdAt |
| ToolCall | toolCallId、toolName、argumentsJson |
| TokenUsage | inputTokens、outputTokens、totalTokens、cacheHitTokens、cacheMissTokens |
| ToolDefinition | toolName、description、parametersSchema、executionMode、readOnly（可选，默认 false）、execute |
| PreparedToolCall | toolCallId、toolName、arguments |
| ToolExecutionContext | sessionId、runId、workspaceRoot、signal、onUpdate（可选） |
| ToolResult | toolCallId、toolName、status、sideEffectStatus、content、details、error、startedAt、finishedAt |
| RunLimits | maxTurns、maxToolCalls、maxDurationMs |
| RunState | sessionId、runId、status、turnCount、toolCallCount、startedAt |
| RunResult | sessionId、runId、stopReason、modelFinishReason、finalMessageId、usage、usageIncomplete、modelAttemptCount、toolResults、unappliedSteers、error、startedAt、finishedAt、durationMs |
| SteerMessage | steerId、content、receivedAt |
| SteerReceipt | steerId、runId、accepted、rejectReason |
| AgentEvent | sessionId、runId、seq、type、timestamp、payload |
| HistorySnapshot | sessionId、historyVersion、messages、checkpoint |
| ContextCheckpoint | checkpointId、historyVersion、coveredThroughMessageId、summary、createdAt |
| ContextResult | historyVersion、messages、checkpoint、estimatedInputTokens、inputBudgetTokens |
| SessionMetadata | sessionId、schemaVersion、workspaceRoot、createdAt、updatedAt |
| SessionEntry | schemaVersion、entryId、sessionId、runId、timestamp、type、payload |
| AppError | code、message、retryable、details |

AgentEvent 的 payload 按 type 固定，不使用任意字段字典代替判别联合：

| 事件类型 | payload 固定字段名 |
|---|---|
| run_start | limits |
| run_end | result |
| turn_start | turnIndex |
| turn_end | turnIndex、finishReason |
| model_delta | requestId、attemptId、channel、text |
| model_retry | requestId、attemptId、nextAttemptId、delayMs、error |
| model_end | requestId、attemptId、purpose、finishReason、usage |
| tool_start | toolCallId、toolName |
| tool_update | toolCallId、content |
| tool_end | result |
| steer_queued | steer |
| steer_applied | steerId、messageId |
| compaction_start | historyVersion、estimatedInputTokens |
| compaction_end | checkpointId、estimatedInputTokensBefore、estimatedInputTokensAfter、usage、error |

**协议语义约束：**

- argumentsJson 是模型返回的原始字符串，可能为空或不是合法 JSON；arguments 是模块二调用管线解析并校验后的参数，不能混用。JSON 解析与 Schema 校验只在模块二进行。
- reasoningContent 属于保留消息的一部分；对接 DeepSeek 时由适配器映射 reasoning_content。
- 用量未知不能填零；cacheHitTokens、cacheMissTokens 是输入用量细分，汇总时不重复相加。
- ToolResult.status 与 sideEffectStatus 分别表达执行结果和真实副作用；失败或取消不等于没有修改。
- RunResult.stopReason、modelFinishReason 和命令结果分别记录；model_stop 不表示业务验证通过。
- ToolDefinition.execute 与 ToolExecutionContext 的 signal、onUpdate 只用于内存运行时，不进入模型声明或会话序列化。
- ToolDefinition.readOnly 为可选声明，表示工具在任何情况下都不产生副作用；只有 read 声明为 true，bash、edit、write 不声明。该字段仅供调用管线在工具抛出未报告的异常时判定 sideEffectStatus，不进入模型声明。
- seq 由事件发布入口统一分配。
- 共享类型不依赖 SDK 响应类型；扩展数据使用 unknown 或可序列化 JSON 类型，不使用 any。运行时边界校验留在对应模块实现。

### 5.3 错误映射表

ErrorCode 在现有 config_not_implemented、config_error、protocol_error、transport_error、tool_error、context_error、persistence_error、cancelled、timeout、internal_error 基础上新增 output_truncated、content_filtered、provider_overloaded（由 M1-R4 实施）。retryable 只表示“原样重发同一请求可能成功”，供后续重试与 CLI 提示使用；初版任何错误都不自动重试。

**模型请求（模块一产生，模块四映射 StopReason）：**

| 来源 | 条件 | ErrorCode | retryable | details | StopReason |
|---|---|---|---|---|---|
| finish_reason | stop，协议完整 | — | — | — | 无待应用 steer 时 model_stop |
| finish_reason | tool_calls，调用结构完整 | — | — | — | 继续执行工具 |
| finish_reason | length | output_truncated | false | finishReason | output_truncated |
| finish_reason | content_filter | content_filtered | false | finishReason | model_error |
| finish_reason | insufficient_system_resource | provider_overloaded | true | finishReason | model_error |
| finish_reason | aborted（服务端中止） | transport_error | true | finishReason | model_error |
| 流 | 正常关闭但缺少 finish_reason | transport_error | true | finishReason=null | model_error |
| 流 | 未知 finish_reason、未知结构、非法用量、终止分片后仍有内容 | protocol_error | false | null | protocol_error |
| 工具调用结构 | 重复 toolCallId、缺少 ID/名称、index 不连续、stop 却带调用、tool_calls 却无调用 | protocol_error | false | null | protocol_error |
| HTTP | 400、422 | protocol_error | false | httpStatus | protocol_error |
| HTTP | 401、402 | config_error | false | httpStatus | model_error |
| HTTP | 429 | transport_error | true | httpStatus | model_error |
| HTTP | 500 | transport_error | true | httpStatus | model_error |
| HTTP | 503 | provider_overloaded | true | httpStatus | model_error |
| HTTP | 其他 4xx（如 404） | transport_error | false | httpStatus | model_error |
| HTTP | 其他 5xx（如 502、504） | transport_error | true | httpStatus | model_error |
| 网络 | 连接失败、流读取中断 | transport_error | true | httpStatus=null | model_error |
| 超时 | 首字超时 | timeout | true | timeoutKind=first_chunk | model_error |
| 超时 | 流空闲超时 | timeout | true | timeoutKind=stream_idle | model_error |
| 用户 | 主动取消 | cancelled | false | null | cancelled |
| 本地 | 请求参数非法（模型名、强度、maxOutputTokens 等） | config_error | false | 字段名 | model_error |
| 本地 | 事件观察者异常 | internal_error | false | null | internal_error |

工具参数非法 JSON 或 Schema 不符不属于模型请求错误：模块一原样返回 ToolCall，模块二生成工具错误结果，Run 继续。

**模块二至六：**

| 来源 | 条件 | ErrorCode | 结果 | StopReason |
|---|---|---|---|---|
| 调用管线 | 未知工具、非法 JSON、Schema 不符、beforeToolCall 拒绝 | tool_error | ToolResult status=error、sideEffectStatus=none，执行次数 0，Run 继续 | — |
| 工具执行 | 普通失败（如 bash 退出码非零） | tool_error | ToolResult status=error，保留证据，Run 继续 | — |
| 工具执行 | 参数未经校验即进入 execute（工具未启动） | tool_error | ToolResult status=error、sideEffectStatus=none，startedAt=null，Run 继续 | — |
| 工具执行 | 声明 readOnly 的工具抛出未报告结果的异常 | tool_error | ToolResult status=error、sideEffectStatus=none，Run 继续 | — |
| 工具执行 | 未声明 readOnly 的工具抛出未报告结果的异常，或返回的 status 与 error 自相矛盾（success 带 error，非 success 无 error） | tool_error | ToolResult status=unknown、sideEffectStatus=unknown | tool_effect_unknown |
| 工具执行 | 取消或超时后副作用不明 | tool_error | ToolResult status=unknown、sideEffectStatus=unknown | tool_effect_unknown |
| 运行限制 | 超过 maxTurns / maxToolCalls / maxDurationMs | — | 未执行调用补齐 not_started 结果 | max_turns / max_tool_calls / max_duration |
| 上下文 | 必要内容超预算、摘要无法覆盖目标前缀 | context_error | 保留原 checkpoint | context_error |
| 上下文 | 摘要请求失败（任一上表模型错误） | 原错误码 | compaction_end.error 记录，保留原 checkpoint；仍超预算时 | context_error |
| 会话 | 关键历史写入失败 | persistence_error | 停止后续副作用 | persistence_error |
| 配置 | 配置读取或校验失败 | config_error | 不启动 Run | — （CLI 退出码 2） |
| 其他 | 未预期异常 | internal_error | — | internal_error |

首次停止原因保持稳定，不被后续清理错误覆盖。

### 5.4 配置入口约定

- 唯一入口为 loadConfig(env, configPath?)，异步返回 Promise<ResolvedConfig>。env 是显式传入的环境变量映射，configPath 是可选配置路径。
- ResolvedConfig 按第 3.1 节分为 model、tools、run、context 四组。defaults.ts 声明类型、已知默认常量及官方模型的上下文窗口，API Key 由用户提供。
- 入口导入时不读取文件、不访问网络、不读取或打印凭证、不创建状态目录。
- 读取与校验实现前，调用明确拒绝：code 为 config_not_implemented，message 为“配置读取与校验尚未实现”，retryable 为 false，details 为 null。不能返回未经校验的默认配置冒充加载成功。
- settings.json、.env 加载、环境变量映射与覆盖、路径解析、数值/版本/凭证/上下文预算校验，在第 5.5 节的配置任务中实现。

### 5.5 后续接续事项

| 后续任务 | 承接内容与时点 |
|---|---|
| 配置读取与校验 | M6-C 已实现 `loadConfig()`，测试覆盖配置优先级、默认值、文件错误、版本、凭证、思考模式和主请求及摘要预算。 |
| M4-C 测试依赖 | 已创建 test/helpers/fake-clock.ts，由测试显式推进单调时间。模型客户端的首字和流空闲超时继续通过测试框架时钟验证 |
| M4-L 测试依赖 | 已创建 ScriptedModel 和 InMemoryHistory，供后续模块复用。测试通过 FishCode 自有接口接入 |

## 6. 模块一：DeepSeek 客户端

### 6.1 目标

仅通过已安装的 OpenAI TypeScript SDK 接入 DeepSeek Chat Completions，保持三个文件的框架。

- 模型可选 Flash（deepseek-flash）和 Pro（deepseek-v4-pro），默认 Flash。
- thinking 可选 enabled、disabled，默认 enabled；reasoningEffort 可选 low、high、max，默认 high，关闭思考时不发送强度。
- maxOutputTokens 未配置时按官方默认值随思考模式取值（第 3.1 节）。
- 固定使用流式请求，向调用方提供正文、思考增量以及最终完整结果，便于后续前端展示和 AgentLoop 使用。
- 保留工具调用协议、主动取消、首字超时、流空闲超时、结束原因和用量统计；初版关闭 SDK 与客户端自动重试。
- 只校验工具调用结构，不解析参数 JSON；错误按第 5.3 节分类。
- 配置由调用方显式传入；不引入多厂商兼容层、独立非流式分支或通用事件流框架。

| 文件 | 职责 |
|---|---|
| src/model/types.ts | ModelClient、ModelRequest、ModelResponse、模型与思考选项、增量回调类型 |
| src/model/deepseek-adapter.ts | 自有消息、工具声明及 DeepSeek 扩展字段转换 |
| src/model/deepseek-client.ts | SDK 调用、流式内部累积、事件回调、取消、超时及结束处理 |

流式累积保留在客户端内部，不创建 stream-accumulator.ts 或 retry-policy.ts。既有 model_retry 事件字段作为后续增强预留，初版不发布该事件。

### 6.2 修订任务

模块一首版已完成（见 Progress.md）。以下修订按 2026-10-29 文档核对与评审结论实施；每项先写失败测试再实现。

**M1-R1：按官方文档修改输出上限默认值**

- [x] 在 defaults.ts 将 maxOutputTokens 改为可选覆盖值，新增按 thinking/reasoningEffort 返回官方默认值的纯函数：disabled 8192、low/high 65536、max 131072。
- [x] 适配器在请求未指定 maxOutputTokens 时使用该函数结果映射为 max_tokens；显式值校验为 1—393216 的整数，越界以 config_error 拒绝且不发请求。
- [x] 摘要请求（purpose=summary、thinking 强制关闭）使用调用方传入的 summaryMaxOutputTokens，不套用思考模式默认值。
- [x] 测试覆盖四种思考状态的默认 max_tokens、显式覆盖、0 与 393217 被拒绝；同步 README 与 .env.example 说明。

**M1-R2：拆分首字超时与流空闲超时**

- [x] 以 firstChunkTimeoutMs、streamIdleTimeoutMs 替换 requestTimeoutMs（DeepSeekClientOptions 与 ModelConfig 同步），校验为正的安全整数且不超过 2147483647。
- [x] 首字计时器在发起请求前启动，收到第一个流式分片时清除并启动空闲计时器；之后每收到一个分片重置空闲计时器。等待增量回调的时间不计入空闲间隔，回调完成后再恢复计时。因此阻塞不返回的观察者不会触发超时，只能由用户取消释放；观察者隔离由 M4-E 的事件发布器负责。
- [x] 两种超时都通过 AbortController 真正中止传输，错误为 code=timeout、details.timeoutKind 分别为 first_chunk / stream_idle；不设置覆盖整个流的总时长计时器。
- [x] SDK 的 timeout 选项只作为建连保底，取值与 firstChunkTimeoutMs 一致，超时同样映射为 timeoutKind=first_chunk；不再保留两套语义不同的超时。
- [x] 测试（测试框架假时钟）：总时长超过 120s 但分片持续到达的流正常完成；首个分片迟迟不到触发首字超时；中途静默超过空闲阈值触发空闲超时；所有路径清理计时器与监听器；超时后无后续有效增量。

**M1-R3：工具参数 JSON 交由模块二处理**

- [x] 客户端移除对 argumentsJson 的 JSON.parse 与对象类型检查；只校验结构：finish_reason=tool_calls、index 从 0 连续、toolCallId 与 toolName 非空、ID 不重复、参数增量均为字符串。
- [x] argumentsJson 原样返回，允许为空字符串或非法 JSON；部分输出与失败响应中仍不暴露可执行调用。
- [x] 修改原有“非法参数 JSON 被拒绝”的测试为“原样返回”，并保留重复 ID、缺失字段、截断与中断不得进入执行阶段的测试。

**M1-R4：按错误映射表分类**

- [x] 在 src/shared/errors.ts 新增 output_truncated、content_filtered、provider_overloaded。
- [x] 客户端与适配器按第 5.3 节“模型请求”表映射 ErrorCode、retryable 与 details，本地参数非法改为 config_error。
- [x] 为表中每一行写一条测试，断言 code、retryable、details 与无自动重发；部分输出保留在 ModelRequestError.partial。

**M1-R5：修订验收**

- [x] 运行模块一指定测试与 npm run check，检查完整输出；对照第 6.3 节逐项确认后在 Progress.md 记录结果。不调用真实模型，不提交 Git。
- [x] 经用户显式同意后，执行一次真实冒烟测试（tools + thinking=high 两轮），在 Progress.md 记录 finish_reason、用量、耗时与消耗。
- [x] 核查真实请求开启思考后未返回 reasoning_content 的原因（用 DEEPSEEK_SMOKE_DEBUG=1 诊断），确认思考增量能实际展示。

### 6.3 验收标准

| 项目 | 通过条件 |
|---|---|
| 模型选择 | deepseek-flash、deepseek-v4-pro 映射正确；非法名称在请求前以 config_error 拒绝 |
| 思考控制 | 关闭、low、high、max 四种状态的请求参数正确；默认 Flash、enabled、high |
| 输出上限 | 未配置时 max_tokens 依次为 8192、65536、65536、131072；显式值越界被拒绝；摘要请求使用摘要上限 |
| 请求适配 | 消息、工具声明和 reasoning_content 转换完整；携带 tools 的三轮“助手调用→工具结果→下一请求”不丢思考或调用关联，执行函数不进入请求 |
| 流式展示 | 正文与思考持续输出，中文分片正确，同片段双字段均保留；增量拼接与最终完整结果一致 |
| 工具调用 | 多工具参数交错仍正确关联；重复 ID、残缺结构、截断或中断调用不能进入执行阶段；非法参数 JSON 原样返回给模块二 |
| 结束与用量 | 正确保存结束原因和最终用量，不把未知值填零，不重复计入缓存用量；部分输出不冒充完成消息 |
| 错误分类 | 第 5.3 节模型请求表中每一行都有对应测试并通过 |
| 取消与超时 | 首字超时与空闲超时分别生效，持续输出的长流不被中止；传输实际停止，无后续有效增量，无遗留计时器或监听器；Run 时长仍仅在检查点判断 |
| 重试边界 | 每次 generate 最多发起一次请求；429、鉴权失败、网络失败、超时或流中断后均不自动重发 |
| 工程检查 | 指定离线测试及静态检查通过，无真实 Key、收费请求或凭证日志；保持三个模型文件的框架 |

**验证命令：** node node_modules/vitest/dist/cli.js --run test/model/adapter.test.ts test/model/deepseek-client.test.ts；npm run check。真实 DeepSeek 接入与不同强度的效果单独验收，不由离线测试代替。

## 7. 模块二：工具注册与调度

### M2-A：Map 注册表与统一调用管线

**创建文件：** src/tool-runtime/registry.ts、prepare-call.ts；test/tool-runtime/registry.test.ts、prepare-call.test.ts。

- [x] 测试注册、重复名称拒绝、未知工具以及模型声明导出。
- [x] 注册时编译 TypeBox schema；声明只导出模型需要的信息，不包含执行函数。
- [x] 参数 Schema 根类型必须是 object，否则注册失败（config_error）；否则工具永远无法被成功调用。
- [x] prepare-call 是唯一解析 argumentsJson 的位置：空字符串、非法 JSON、非对象 JSON 均生成 tool_error 结果，content 向模型说明错误以便修正。
- [x] JSON.parse 后严格校验，不默认将字符串数字等偷偷转换为合法参数。
- [x] 执行前调用 beforeToolCall，允许拒绝；实际执行后调用 afterToolCall。
- [x] 校验失败、工具异常和钩子异常按第 5.3 节统一分类；后置钩子错误保留真实执行事实。
- [x] ToolResult 区分模型可读内容和日志详情；错误不能仅写一句文本却仍标记成功。
- [x] 管线校验工具返回值：status=success 当且仅当 error=null，自相矛盾的结果降级为 unknown/unknown，不被采信。
- [x] ToolDefinition 增加可选 readOnly：声明只读的工具抛出异常记为 error/none；未声明的工具保守记为 unknown/unknown。参数未经校验即进入 execute 记为 error/none（工具未启动）。

**验收 M2-A：** 未注册工具、空参数、非法 JSON、缺少字段和被拒绝调用的执行次数为 0，且均产生 status=error、sideEffectStatus=none 的结果；合法工具定义可在不使用 any 的情况下注册并调用；模型声明可序列化。

### M2-B：有上限的批量执行器

**创建文件：** src/tool-runtime/execute-batch.ts；test/tool-runtime/execute-batch.test.ts。

- [x] 提供 sequential / parallel 全局模式；任一工具要求 sequential 时整批串行，沿用讨论中的 Pi 规则。
- [x] 并行模式先按调用顺序完成准备，再以工作池执行；活动调用数量不超过 maxConcurrency。
- [x] 每项完成时发布 `tool_end` 事件。串行批次等待当前结果消息提交后再启动下一项；并行批次收齐结果后按原调用顺序一次提交。
- [x] 取消后停止派发新调用，等待已启动调用清理；未启动、已取消、结果未知分别记录。
- [x] 每个调用都有结束状态，工具超时不通过“只返回超时但后台继续”实现。
- [x] 同一批重复调用 ID 在派发前整体拒绝；不为普通写入自动加重试。

**验收 M2-B：** 并发上限为 2 时峰值恰为不超过 2；B 先于 A 完成时事件为 B/A，返回结果仍为 A/B；取消后剩余排队调用启动次数为 0。

**验证命令：** node node_modules/vitest/dist/cli.js --run test/tool-runtime。

## 8. 模块三：read / bash / edit / write

### M3-F：工具共用的底层能力

**创建文件：** src/platform 全部六个文件；test/tools/workspace.test.ts。

- [x] 工作区路径解析同时检查规范化路径和真实路径；新文件检查最近存在的父目录，处理 ../、不同盘符、符号链接和目录目标。
- [x] 文件工具允许范围默认是当前 workspace；需要其他根目录时由宿主配置，模型参数不能改变授权根。
- [x] file-queue.ts 以真实路径为键，为同文件完整读改写过程排队；未存在文件使用规范化绝对路径。
- [x] process-runner.ts 使用明确 executable 与 argv，工作目录固定在配置工作区或合法子目录。
- [x] process-tree.ts 处理 Windows 与 POSIX 子进程树终止；命令输出关闭后才完成清理。实际平台验证范围见 Progress.md。
- [x] output-limit.ts 按字节和行数截断，保持 UTF-8 边界，生成继续读取或完整日志位置。
- [x] Windows 显式发现或配置 Git Bash；找不到时报告依赖缺失，不静默切换成另一种 shell。
- [x] 文件操作和进程操作通过可注入接口测试；首版只实现本地 backend。

**验收 M3-F：** 临时工作区内操作成功；路径逃逸、跨根符号链接和向目录写文件被拒绝；中文输出不乱码；Bash 缺失有明确诊断。工作目录检查是应用约束，不宣称 Bash 获得 OS 沙箱。

### M3-R：read

**创建文件：** src/tools/read.ts；test/tools/read.test.ts。

- [x] 定义中声明 `readOnly: true`（read 不修改任何文件），使读取异常（权限、IO 错误）记为 error/none，不触发 tool_effect_unknown 而终止 Run；bash、edit、write 不声明该字段。
- [x] TypeBox 参数为 path、可选 offset（1 起始正整数）、limit（正整数），根类型为 object。
- [x] 读取 UTF-8 文本，返回文件路径、行号范围、文本和继续读取提示；首版不处理图像。
- [x] 默认读取 200 行，正文最多 32768 字节；超长单行明确标记截断，不伪造完整内容。
- [x] 大文件采用有读取/内存边界的处理，不能把输出截断误当作读取内存已受限。
- [x] 空文件、越界、不可读、二进制文件和取消分别有明确结果。

**验收 M3-R：** read 的工具定义 readOnly 为 true，读取抛出异常时结果为 error/none；offset=3、limit=2 返回第 3、4 行；CRLF 行号正确；截断后 nextOffset 正确；空文件正常返回；越界不会误读其他范围。

### M3-B：bash

**创建文件：** src/tools/bash.ts；test/tools/bash.test.ts。

- [x] 参数为 command 和可选 timeout（秒）；执行上下文明确 shell 类型和工作区。
- [x] 创建 Bash 子进程，流式收集 stdout/stderr，节流发布进度。
- [x] 返回退出码、耗时、输出和截断信息；非零退出码返回错误结果并保留已收集的输出。
- [x] 超时或取消终止进程树，结束前清理计时器、监听器和文件句柄。Windows Git Bash 在命令执行前记录 MSYS PID 与进程组，供主进程提前退出后的清理使用。实际平台验证范围见 Progress.md。
- [x] 为运行进程构造明确环境，不自动传入 DeepSeek API Key；项目确有凭证需求时由宿主显式配置。
- [x] 工具说明中写明用法边界（执行目录、超时、输出截断）；使用 rg、git diff 等的行为指引放在系统提示词（M4-P）。
- [x] 短输出留在内存。超过 2,000 行或 32 KiB 时，将完整输出写入系统临时目录，返回输出末尾及日志路径。`read` 可回查当前进程生成的日志。
- [x] 不把命令参数校验或 cwd 限制宣称为任意命令的沙箱。

**验收 M3-B：** 输出、退出码和进度一致；退出码 1 被保留为失败证据；父进程提前退出后，超时或取消仍可清理占用管道的同组后台进程；日志截断不丢完整日志引用；默认环境中不存在 DeepSeek Key。

### M3-E：edit

**创建文件：** src/tools/edit.ts；test/tools/edit.test.ts。

- [x] 参数采用 path + edits[]，每个 edit 含 oldText/newText；拒绝空 oldText 和空 edits。
- [x] 在原始文件快照中定位所有匹配，要求每项唯一且互不重叠。
- [x] 无匹配、多匹配或重叠时整次修改失败，原文件不变。
- [x] 按原始位置从后向前应用替换，只写入一次；同文件完整操作进入文件队列。
- [x] 保留 BOM 和原换行风格；差异生成复用 diff。
- [x] 使用同目录临时文件和受控替换减少中途损坏；替换失败明确报错，不能宣称跨文件事务。
- [x] 取消发生在提交后时记录真实已发生的修改或未知状态，不报告为从未执行。

**验收 M3-E：** 两处不重叠修改同时正确；零/多匹配不写入；Windows CRLF 与 BOM 不丢失；并发同文件修改不发生基于过期快照的覆盖；返回差异可对应实际文件。

### M3-W：write 与工具集装配

**创建文件：** src/tools/write.ts、index.ts；test/tools/write.test.ts。

- [x] 参数为 path、content、可选 overwrite（默认 false）；支持显式整文件重写。
- [x] 新文件采用排他创建避免意外覆盖；父目录创建也受路径范围检查。
- [x] 已存在文件 overwrite=false 时不改变内容；overwrite=true 时使用受控替换。
- [x] 文件创建后写入失败可能已产生副作用，保留真实/未知状态，禁止误标为未执行。
- [x] index.ts 只装配 read、bash、edit、write；read 可并行且声明 readOnly: true，bash/edit/write 默认要求串行且不声明 readOnly。
- [x] 不新增独立 grep、find、ls 工具；这些需求通过 bash 完成。

**验收 M3-W：** 新文件成功创建；默认不覆盖已有文件；显式覆盖行为正确；只注册四个工具，仅 read 的 readOnly 为 true；所有失败路径都有可追查状态。

**验证命令：** node node_modules/vitest/dist/cli.js --run test/tools。Bash/平台测试缺少必要环境时必须列出未验收项，不得把跳过等同于通过。

## 9. 模块四：系统提示词与 AgentLoop

### M4-P：系统提示词

**创建文件：** src/agent/system-prompt.ts；test/agent/system-prompt.test.ts。

- [x] 提供纯函数 buildSystemPrompt(input)，输入为工作区根路径、平台（win32/linux/darwin）与 shell 类型（git-bash/bash）、已注册工具名称列表、可选项目规则文本（AGENTS.md 原文）；只返回提示词正文字符串，由 AgentLoop 包装为 SystemMessage（messageId 固定为 system，createdAt 取 Run 开始时间）。不读取文件、环境变量或时钟。
- [x] 工具名称须为 read、bash、edit、write 的非空、不重复子集，否则以 config_error 拒绝；输出按 read→bash→edit→write 固定顺序，未注册工具的条目与专属指引一并省略。
- [x] 固定段落顺序：角色与目标 → 工作环境（工作区、平台、Bash 类型；Git Bash 下同时给出 /盘符/ 形式路径）→ 工具使用指引 → 编码与验证规范 → 停止与汇报要求 → 优先级 → 项目规则。
- [x] 工具使用指引：用 bash 执行 rg/ls/find/git diff 等查询及项目规定的检查；不用 bash 修改文件；不运行交互式或常驻命令；修改前先 read 当前原文；edit 的 oldText 必须唯一且取自最新读取，失败后重新读取；整文件重写才使用 write 且显式 overwrite；结果未知时先核实再重做。不描述未注册的工具，不重复工具 Schema。
- [x] 编码与验证规范：遵守项目规则；修改后运行与改动相关的检查；只依据工具结果报告“已修改/已验证”，不得把计划或推测当作完成；未验证时如实说明；摘要只用于定位。
- [x] 停止与汇报要求：任务完成或无法继续时给出最终回答，列出修改文件、执行的检查及其退出结果、未完成项；需要用户决定时停止并提问，不自行扩大范围；运行中追加的消息以最新一条为准。
- [x] 优先级：用户当前指令 > 项目规则 > 默认规范；项目规则不能解除“不自动提交或推送 Git”“目录限制不是沙箱”。
- [x] 项目规则段以 <project_rules source="AGENTS.md"> 包裹原文并标明来源，不裁剪、不转义、不截断；为空或仅含空白时省略整段。
- [x] 输出确定：相同输入逐字节相同，统一 LF，不包含时间戳、随机 ID 或每轮变化的内容，便于命中 DeepSeek 前缀缓存；不包含 API Key 或环境变量值。

**验收 M4-P：** 快照测试覆盖有/无项目规则两种情况；相同输入（含打乱工具顺序）两次输出一致；行首“- 工具名：”格式的工具条目恰为已注册工具；不含凭证或时间信息；项目规则全文保留；未知工具名被拒绝。

### M4-L：主循环与历史

**创建文件：** src/agent/agent-loop.ts、test/agent/agent-loop.test.ts、test/helpers/scripted-model.ts、test/helpers/in-memory-history.ts。

- [x] 注入 ModelClient、工具注册表、批量工具执行器、ContextManager、HistoryStore、EventSink、时钟和 M4-P 生成的系统提示词。
- [x] 系统提示词作为上下文首条消息交给 ContextManager，与历史分开保存，不随每次 Run 重复追加到历史。
- [x] 每次启动只追加一次初始用户消息，建立 runId。同一 AgentLoop 实例内，同会话已有活动 Run 时拒绝再次启动。
- [x] 每轮执行“检查默认模型轮次上限 → 应用已注入的 steer → 准备上下文 → 请求模型 → 判断响应 → 执行工具 → 保存结果”。
- [x] 正常无工具响应先检查待应用 steer，无补充才以 model_stop 结束。
- [x] 同步完成最终队列检查与接收入口关闭。发现已接收补充则继续，队列为空时先关闭接收，再异步保存最终结果。
- [x] 先提交包含整批 `toolCalls` 的助手消息，再执行工具。每个结果用一条 `role: "tool"` 消息关联原 `toolCallId`，执行状态和错误详情保存在同一行。
- [x] 普通工具错误作为结果继续。模型请求错误、未知副作用和基础设施错误按第 5.3 节映射 StopReason 并结束。
- [x] 流式展示与可发送历史分开。失败请求的残缺工具调用不提交，已有未配对工具调用的历史在补齐前不可发送。

**验收 M4-L：** 脚本模型可完成 read→edit→bash 失败→edit→bash 成功→最终回答；所有工具结果关联正确；模型请求失败后不重放已发生的修改；每次模型请求的首条消息均为同一系统提示词。

M4-C 接续工具额度、时长检查和主动取消。M4-S 接入实际的 steer 队列与接收回执。M4-E 接续独立的事件发布器与完整事件验收。离线验收见 [Progress.md](Progress.md#m4-l主循环与历史)。

### M4-C：运行限制、主动取消和清理

新增 src/agent/run-control.ts、test/agent/run-control.test.ts 和 test/helpers/fake-clock.ts。在 AgentLoop、DeepSeek 客户端和工具调用管线接入控制逻辑，补充集成测试。

- [x] 检查点位于上下文处理前后、模型请求前后、工具派发前和批次结束后。
- [x] maxTurns 计逻辑主模型轮次，最后一轮返回的工具调用仍可执行。模型调用尝试单独统计，DeepSeek 每次 generate 最多发起一次 HTTP 请求。M5 的摘要请求独立于主模型轮次。
- [x] maxToolCalls 在工具通过最终参数校验并实际启动时计数。派发前按整批调用数与剩余额度比较，超额时补齐全部 not_started 结果。
- [x] maxDurationMs 仅在检查点用注入的单调时钟判断。达到上限时停止后续工作，正常等待已启动操作返回。
- [x] cancel(sessionId, runId) 核对活动 Run，首次接受时同步登记停止状态并触发其 signal。重复取消和过期 runId 不再触发信号。
- [x] 等待已启动操作清理，保存工具结果及最终 Run 记录，再发布结束事件并释放当前 Run 的会话槽位。写入失败时在最终结果中报告错误。
- [x] 模型和工具在确定致命错误时同步通知 RunControl，保留首次停止原因。后续清理或写入错误可作为附加诊断记录。

**验收 M4-C：** 假时钟越过总时长时，未返回的模型请求不被 Run 自动 abort；它返回后停止下一轮。主动取消能终止同一请求。工具额度不足不执行半批调用。清理前同会话仍不能启动第二个 Run。

### M4-S：仅 steer 的输入队列

**创建文件：** src/agent/steer-inbox.ts；test/agent/steer-inbox.test.ts；补充 agent-loop.test.ts。

- [x] steer(sessionId, runId, content) 同步入队并返回回执。AgentLoop 在安全检查点或收尾时串行写入接收记录，消息有稳定 ID 和接收顺序。
- [x] 在当前助手响应及其工具结果完整处理后、下一次上下文准备前应用补充。
- [x] 每次取队列快照，按 FIFO 提交用户消息后读取新的历史快照，连续修正可以进入同一轮模型请求。
- [x] 消费点后到达的消息留到下个检查点。最终纯文本响应之后也检查队列。
- [x] 在安全检查点或收尾时发布 steer_queued，提交用户消息并写入关联记录后发布 steer_applied。用户消息 ID 由 steerId 派生，供应用记录写入失败时核对。
- [x] 取消、失败、超限时把未应用消息保留在 RunResult 和会话记录中。补充只属于已关联的 Run。
- [x] 检查队列与关闭入口同步完成。停止或收尾时返回 accepted=false 和 run_stopping/run_finishing，已接收的消息要么提交，要么保留在未应用列表中。
- [x] 初版只提供当前 Run 的 steer 输入。
- [ ] CLI 在 closing 期间保留未提交的输入草稿并明确提示，随 M6-C 交付与验收。

**验收 M4-S：** 工具执行中追加的要求在下一轮出现一次，多个补充顺序正确，消费快照后到达的补充进入后续轮次。最终回答期间接收的补充继续应用，阻塞最终记录写入时的新输入明确拒绝。取消、失败、超限及历史写入错误路径保留已接收输入的可查询结果。

### M4-E：统一事件和最终结果

**创建文件：** src/agent/event-publisher.ts；test/agent/events.test.ts。

- [x] 每个 Run 的发布器同步分配单调递增的 seq，复制事件负载后按 FIFO 异步投递。
- [x] 转发模型增量、模型结束与工具事件，并生成 Run、Turn、steer 事件。工具实际启动时产生 tool_start。发布器支持压缩事件协议，运行时接线由 M5-I 完成。model_retry 留作后续增强。
- [x] AgentLoop 继续等待关键历史写入，失败时停止后续副作用。观察者抛错、拒绝或等待超时均记录诊断，事件投递独立于执行和清理。
- [x] 收尾和最终历史写入完成后，用最终 RunResult 入队 run_end 并关闭发布器。写入失败时先在结果中体现错误，再入队并释放运行槽位。
- [x] 每个 Run 只接受一次 run_end。关闭后忽略迟到回调，已入队事件始终携带原 runId。
- [x] 汇总已知用量与 usageIncomplete，保留真实命令证据。业务验证结果以工具退出码或其他验证证据为准。

**验收 M4-E：** 正常、错误、取消、超限均恰有一个 run_end；事件与返回结果状态一致；一次失败工具事件后仍能继续修复；旧 Run 的事件不会改变新 Run 状态。

**验证命令：** node node_modules/vitest/dist/cli.js --run test/agent。

## 10. 模块五：上下文管理器

### M5-T：上下文组装、估算与消息分组

**创建文件：** src/context/manager.ts、token-estimator.ts、message-blocks.ts；test/context/token-estimator.test.ts、message-blocks.test.ts、manager.test.ts。

- [x] 实现 `ContextManager.prepare`，将系统提示词（含项目规则）、工具声明、摘要和保留历史纳入预算。AgentLoop 向 `prepare` 与 `generate` 传递同一组请求参数。
- [x] 输入预算 = contextWindow - 本次请求实际 maxOutputTokens（含第 3.1 节按思考模式取值的默认值）- safetyMargin。非法数值或非正预算返回 `config_error`。
- [x] 上下文顺序为“系统提示词 → 摘要 → 已覆盖但尚待响应的用户原文 → 未覆盖历史”。已有摘要以单条标明来源的用户角色消息呈现，覆盖点必须是完整块末尾。
- [x] TokenEstimator 使用固定混合估算：按 Unicode 码点遍历，Script=Han 的汉字权重 0.6，其余码点权重 0.3；整数累加十分之一 token 后向上取整。不提供 tokenizer 替换接口，不增加 Python 或分词依赖。结合最近有效主请求 usage 与新增消息估算；估算不是精确计数或保证不低估的上界。
- [x] 用实际组装的请求校验已提供的 usage 基准。摘要检查点或前缀变化时全量重估。实际响应记录和 checkpoint 提交时的显式失效归 M5-I。
- [x] 将助手调用与全部配对工具结果视为一个完整块，从后向前按预算选择保留范围。切点可位于同一 Run 内的完整块之间，即使当前请求尚无最终回答，较早的工具块也可以整体进入摘要。超预算时返回 `context_error`，并在有候选时给出待压缩前缀的末条消息 ID。M5-C 负责生成摘要。
- [x] 系统提示词和最近一次最终回答之后的用户消息（含 steer）保留原文，原文只占用一次预算。覆盖边界之前的待响应用户消息既提供给摘要模型作为任务背景，也原样放在主请求的摘要之后。最终回答到来后，这些已覆盖的用户消息由摘要承载。原始历史保持完整。
- [x] 保留消息中的 `reasoningContent` 原文并计入估算。携带工具声明的请求由 DeepSeek 适配器将该字段映射到 `reasoning_content`。

**验收 M5-T**覆盖中文、代码、工具 schema 和思考字段的估算，按完整块切分，以及思考模式与非思考模式的输入预算。使用已有摘要时，只补发已覆盖但尚未响应的用户原文。用户输入与 steer 各出现一次，已覆盖的工具结果由摘要承载。

**必留内容的预算限制。** 如果系统提示词、已有摘要、工具声明和待响应用户原文的混合估算已超过预算，`prepare` 返回 `context_error`，候选切点为空。工具块按完整块计入近期保留预算。

**估算口径差异（暂缓处理）。** 前缀匹配时，超预算判定可用有效 usage 加新增消息估算，选择切点仍用纯混合估算。因此可能判定超预算，但按纯混合估算保留了全部消息块，最终返回 `context_error` 且候选切点为空。

#### M5-T 的 token-estimator 子任务（2026-11-28 确认）

这一子任务交付了 `src/context/token-estimator.ts`、`test/context/token-estimator.test.ts` 和固定离线实验夹具。上下文组装和请求参数接线的验收记录见 Progress.md。

**实验依据：** 2026-11-28 对用户提供的 DeepSeek V4 本地 tokenizer 测试 58 条文本，另有 3 条长文本放大实验。34 条常规样本的加权绝对误差由直接 /4 的 27.19% 降至混合方案的 13.49%；全部 57 条非空样本分别为 46.93% 和 36.44%。混合方案仍会低估随机字符串、生僻字和 emoji，也会高估部分英文。采用固定混合权重，不拟合额外系数；不采纳实验报告中可选的运行时 tokenizer 接口。方法、具体数据及边界见 Progress.md 的 M5-T 记录。

**接口与计数规则：**

- 导出 `estimateTextTokens(text)`、`estimateMessageTokens(message)` 及具体类 `TokenEstimator`，不引入可注入的分词策略接口。
- `TokenEstimator.estimate(input)` 返回 `tokens`、`source`（`mixed` / `usage-plus-tail`）、`usageTokens`、`estimatedTokens`。`input` 包含 sessionId、checkpointId，以及 ModelRequest 中的 messages、tools、model、thinking、reasoningEffort、purpose；省略模型参数时使用现有默认值。
- 文本不 trim、不规范化换行、不做 Unicode normalization。每条消息汇总 content、reasoningContent、所有工具调用名称和原始 argumentsJson 的权重后取整；argumentsJson 不再次 JSON.stringify。内部 messageId、createdAt 不计入；思考文本始终计入，是对无工具时适配器省略该字段的保守处理，不删除或改写原消息。
- 工具声明转换为模型可见的 function/name/description/parameters 结构，逐声明序列化后估算；执行函数和运行时字段不参与。摘要请求不计工具声明，始终全量估算。
- `observe(input, response)` 只接受已正常结束、结构完整且 usage 完整合法的单次主请求；调用方必须在完整助手消息提交后调用，input 是对应请求的发送快照，尚不含这条响应。基准使用 inputTokens + outputTokens，不重复加缓存输入，不使用 Run 累计用量。
- 基准只保存会话、checkpoint、覆盖消息数、末条助手 messageId、模型/思考配置与模型可见前缀的指纹及用量。`estimate` 只有匹配这些信息才使用基准加后续消息估算；旧正文、思考、调用参数/ID、工具声明、模型、系统提示词或 checkpoint 变化后全量回退。内部时间戳改变不使基准失效。
- `invalidate()` 显式清空基准。摘要响应、失败响应、缺失/非法用量不替换有效主请求基准。一个估算器实例由一个会话持有，同时检查 sessionId 防止误用。
- 输入预算与安全余量由 ContextManager 处理。2048 固定余量不能覆盖所有长文本误差；超限按既有 context_error 策略处理，不自动改用 tokenizer、不追加未经实验支持的补偿系数。
- 全量估算未另加消息角色、工具关联 ID、聊天模板分隔符等协议开销；有效 usage 基准包含已发生请求的提供方计数，但基准加尾部仍只是下一次请求的近似。不得把本地纯文本分词结果当作完整 API prompt_tokens。

**执行与验收：**

- [x] 先写文本、消息/工具覆盖、usage 增量、前缀失效、跨会话、摘要隔离和异常用量测试，运行确认失败后实现。
- [x] 用固定文本与本地官方 tokenizer 已记录的计数构造实验回归，比较混合方案与直接 /4，保留明显低估和英文高估案例；默认测试不依赖外部 tokenizer 目录或在线 API。
- [x] 运行 `node node_modules/vitest/dist/cli.js --run test/context/token-estimator.test.ts`、相关离线回归和 `npm run check`，将算法变更、实验方法/误差/局限及实际验证结果写入 Progress.md。未经要求不提交 Git。

### M5-C：结构化滚动摘要

**交付文件**为 `src/context/compactor.ts`、`src/context/summary-prompt.ts`、`test/context/compactor.test.ts` 和 `test/live/run-compactor-smoke.ps1`。

- [x] 接收 M5-T 选出的完整块末尾，以“旧摘要 + 尚未覆盖的连续前缀”生成新摘要。该前缀可包含当前 Run 内已配对的工具块。待响应用户消息的原文由主请求保留。
- [x] 独立计算摘要输入预算 `contextWindow - summaryMaxOutputTokens - safetyMargin`。完整材料估算符合预算时只调用一次模型，超预算返回 `context_error`，且模型调用数为零。
- [x] 摘要请求使用 `purpose: "summary"`、同一模型、关闭思考、空工具列表和 `summaryMaxOutputTokens`。长工具结果在资料中保留状态、可识别的关键错误和日志位置。
- [x] 输出验证七个固定段落和段落正文。工具调用、异常结束或截断不得生成草稿。成功时返回覆盖边界、历史版本和 usage。失败时保留可获得的用量。
- [x] 用户手动运行 `pwsh -NoProfile -File .\test\live\run-compactor-smoke.ps1`，`deepseek-flash` 的单次真实摘要冒烟通过。摘要保留旧约束、失败证据和待办，实测用量见 Progress.md。

**验收 M5-C**覆盖合法边界上的单次摘要、完整材料超预算时零调用、拒绝残缺或带工具调用的摘要，以及失败后原快照和旧 checkpoint 保持完整。主请求复算和 checkpoint 提交归 M5-I。摘要中的路径和结论用于定位，实际编辑前仍由主任务读取当前原文。

### M5-I：Loop 集成、取消和检查点提交

**修改文件**包括 `src/agent/agent-loop.ts`、`src/context/manager.ts`、`src/context/compactor.ts` 及相关共享接口。验收用例在 `manager.test.ts` 和 `agent-loop.test.ts`。

- [x] 在消息配对完成的检查点调用 `prepare`。主请求超预算且有合法切点时，按固定 `historyVersion` 生成一次摘要。
- [x] 正常助手消息提交后，用实际发送的主请求调用 `observe`。每个会话单独持有 usage 基准，新 checkpoint 提交成功后使该会话的旧基准失效。
- [x] 用独立估算器预览摘要草稿组装出的主请求。复算通过且版本匹配的 checkpoint 写入 `HistoryStore` 后，Loop 重新读取快照。复算或写入失败保留原 checkpoint 和原始历史。
- [x] 摘要期间 steer 入队，提交后在下一次准备上下文前应用。摘要使用的历史版本保持固定。
- [x] 摘要使用同一个 Run 的取消信号。在实际发出摘要请求前、收到结果后和提交前调用 `RunControl.checkpoint()`。时长在检查点判断。提交前取消或超限时保留原 checkpoint 和已知用量。
- [x] 成对发布 `compaction_start/end`，记录前后估算、摘要 usage 和错误。摘要实际请求进入 `modelAttemptCount` 和 Run 用量，主模型 Turn 和工具额度仍按原规则统计。
- [x] 首版仅在主请求发出前主动压缩。提供方拒绝和输出截断沿原路径结束。自动 compact-and-retry 与手动 `/compact` 留作后续扩展。

**验收 M5-I：** 压缩后下一轮使用新摘要且无重复尾部；压缩期间追加的 steer 后续应用一次；取消不写入半成品检查点；摘要用量进入 Run 汇总。

**验证命令：** node node_modules/vitest/dist/cli.js --run test/context test/agent。

## 11. 模块六：会话持久化与 CLI

### M6-J：JSONL 与 SessionManager

**创建文件：** src/session/jsonl-store.ts、session-manager.ts；test/session/jsonl-store.test.ts、session-manager.test.ts。

- [x] SessionStore 按 sessionId 管理原始条目。JSONL 每条带 schemaVersion、entryId、sessionId、时间和关联 Run。
- [x] 保存会话元数据、已提交消息、Run 开始/结束、steer 接收/应用和压缩检查点。工具消息的 `execution` 保存状态、副作用和诊断详情。
- [x] 模型 token 增量用于界面，完整响应才提交。助手消息中的 `toolCalls` 记录调用 ID、工具名和参数。这条消息刷新成功后才允许派发工具。
- [x] 串行模式下，每个调用结束后，先追加并刷新它的工具消息，再启动下一个调用。结果提交失败时停止派发。
- [x] 并行模式下，每项完成即发布 `tool_end` 界面事件。整批完成后按原调用顺序将工具消息一次追加并刷新，每条消息独占一行。下一轮模型请求和正常结束均等待提交成功。
- [x] 同一进程内，同会话写入排队。状态默认放在用户目录下的 .fishcode，路径和 sessionId 受状态根约束。
- [x] AgentLoop 通过 HistoryStore 使用真实存储，模型客户端只处理模型请求。

**验收 M6-J：** 重启后可重建完整消息及当前检查点；并发追加不交错行，未提交的模型片段只在界面可见。助手消息保存失败时工具启动数为 0。串行 A 的结果保存失败时 B 不启动。并行 B 先于 A 完成时，事件顺序为 B、A；整批结束后会话文件按 A、B 保存，两条结果共用一次刷新。

**验证命令：** node node_modules/vitest/dist/cli.js --run test/session test/agent test/tool-runtime。

**验收进度（2026-11-29）：** 离线验收通过。全量离线回归 22 个文件、480 项通过，`npm run check` 通过（Biome 69 个文件，TypeScript 无错误）。

- 已有测试覆盖：重启后重建消息与最新检查点、24 条并发追加各占一行、`model_delta` 不落盘、助手消息保存失败时不派发工具、并行事件顺序 B、A 且文件按 A、B 保存、批次刷新失败或校验失败时不留前缀、过期检查点被版本校验拒绝、会话 ID 与目录链接不能逃逸状态根。
- 临时探测验证、尚缺固定测试的两项：
  - 真实 JsonlStore 下串行 A 的结果保存失败，B 记为 `not_started` 且未启动，Run 以 `persistence_error` 结束。现有串行测试只覆盖提交顺序，没有覆盖提交失败。
  - 真实 AgentLoop 并行批次只触发一次刷新。现有测试只在 `SessionManager.appendBatch` 层断言了刷新次数。
- 遗留事项（不阻塞 M6-J）：
  - M6-R 已处理缺少换行的尾部片段。完整行损坏仍会阻止读取和续写。
  - 写入失败后，同一 JsonlStore 实例对该会话的读写都会拒绝，恢复需新建实例。
  - `SessionMetadata.updatedAt` 创建后不再更新。M6-C 的历史会话列表按日志中最近一条完整记录的时间排序。
  - `tool_intent`、`tool_end` 条目类型仍保留在协议中，但 AgentLoop 已改为把执行证据写在工具消息的 `execution` 中，不再写这两类条目。M6-R 恢复时应以助手 `toolCalls` 和工具消息配对为准。

### M6-R：恢复与未知副作用

**实现与测试：** src/session/recovery.ts、src/session/recovery-backups.ts、test/session/recovery.test.ts。

- [x] 先检查条目的 schemaVersion，未知版本报告行号和实际值。Run 开始、结束记录按 runId 配对，拒绝重复开始、孤立或重复结束、结束记录与负载 ID 冲突；只有开始记录的 Run 列入 `SessionRecovery.interruptedRunIds`。
- [x] 只解析到最后一个换行。完整前缀通过校验后，将原文件的全部字节备份至同目录的 `<sessionId>.jsonl.<UUID>.bak` 并刷新，再截去尾部片段。后续追加从新行开始。没有完整会话头、完整行损坏或版本未知时停止。
- [x] 开始新 Run 前按助手 `toolCalls` 与同一 Run 的 `toolCallId` 核对已提交结果。保留原助手消息和已有结果，只给末批缺少的结果按调用顺序补写 `role: "tool"`、`execution.status: "unknown"`。冲突或历史中间缺配对时阻止启动。
- [x] 补写的工具消息说明“执行结果未知，需核查副作用”。涉及 `edit`、`write` 时，恢复事件的第一条提示和对应工具消息都以“先读取当前文件确认状态”开头。恢复只处理日志，不执行工具。普通运行中读取快照不会为尚在执行的工具补写结果。
- [x] 已完成的工具结果不重放。按接收顺序将未应用的补充及其来源 Run 放入 `SessionRecovery.unappliedSteers`，合并收尾记录中留存的补充。已写入稳定 ID 的用户消息代表已应用，即使崩溃时尚未来得及写应用标记。普通新 Run 仅报告续接信息。
- [x] 使用原始历史和最近完整提交的 checkpoint 重建上下文。新 checkpoint 写到一半时，使用上一份摘要以及之后的原文。
- [x] 每次尾部修复在 `<sessionId>.jsonl.recovery.json` 记录备份文件名、时间、原始字节数、保留字节数和完整行数。诊断文件刷新并替换成功后才截断活动日志。后续进程可从恢复结果定位最新备份，全部备份记录保存在旁路文件中。

**并发边界与遗留事项。** 当前 CLI 按单进程设计，同一进程内按会话文件排队。不同进程可以先后打开会话；跨进程同时写入或修复同一会话尚未支持。跨进程写锁及持锁进程崩溃后的释放放到支持多进程写入时实现。`/continue` 的命令解析及用户显式续接属于 M6-C。

**验收 M6-R：** 尾部半行可诊断；未知版本不启动；崩溃在写入后、结果保存前的恢复不会再次写文件；恢复后工具消息 ID 全部配对。

**验收记录（2026-11-30）：** Windows 上全部离线回归 23 个文件、497 项通过，`npm run check` 通过。恢复测试覆盖未知版本阻止 Run 启动、待应用 steer 去重、中断 Run、半写 checkpoint 及独立进程读取备份诊断。[详细记录](Progress.md#m6-r-恢复验收)

### M6-C：CLI 装配

**涉及文件。** `package.json` 注册命令，`src/cli/main.ts` 装配模块和管理终端输入，`commands.ts` 处理交互命令，`render.ts` 显示事件。`test/cli/cli.test.ts` 验证命令和交互，README 提供启动说明。

- [x] **1. 注册启动命令 `FishCode`。** 从仓库安装或链接本地命令后，可以在 PowerShell 和 Bash 中执行 `FishCode [--workspace <目录>] [--session <会话ID>] [--prompt <任务>]`。`--workspace` 默认是终端当前目录。`--session` 直接打开指定会话。交互启动时有历史则列出当前工作区的会话供选择，输入 `0` 可以新建，当前工作区无历史时直接新建。`--prompt` 执行一条任务后退出。管道输入或 `--prompt` 省略 `--session` 时直接新建。参数或配置错误在启动 Run 前返回退出码 `2`。
- [x] **2. 装配运行模块。** 先完成第 5.5 节的 `loadConfig()`，再由 `main.ts` 装配工作区、系统提示词、DeepSeek 客户端、`read`、`edit`、`write`、`bash`、上下文管理器、压缩器、会话存储和 AgentLoop。首次请求前读取工作区 `AGENTS.md` 原文，超预算时明确报错。打开已有会话时先恢复并显示中断、待核查和待应用的补充。依赖方向由 CLI 指向核心模块。
- [x] **3. 接通交互输入和输出。** 空闲时的普通输入启动一个 Run，运行中的普通输入提交给当前 Run 作为补充指令（steer）。在停止或收尾期间收到输入时提示“未提交”，原文留在 CLI 草稿中供用户重发或续接。流式输出期间保持输入可用，同时显示模型正文、工具状态、补充指令的应用状态、压缩和停止原因。默认省略完整推理内容。
- [x] **4. 实现 `/cancel`。** 用当前会话 ID 和运行 ID 调用 AgentLoop 的取消入口。运行时按 `Ctrl+C` 走同一路径。停止派发新工具，等待已启动的工具及其子进程收尾，保存结果和未应用的补充，再回到输入界面。已生效的修改保留。空闲时提示当前没有运行中的任务。
- [x] **5. 实现 `/continue`。** 空闲时在当前会话中按日志顺序找最近一个已保存原始用户请求、仍待续接的任务。缺少 `run_end`、以失败或取消等非正常原因结束，或仍有未应用 steer 的任务可作为候选。显示选中的原任务，找不到时提示“当前会话没有待续接任务”。新 Run 记录原运行 ID，按原顺序应用该任务的补充并沿用原 `steerId` 去重。遇到结果未知的 `edit`、`write`，先读取当前文件核查。工具只由新 Run 发出的新调用触发。续接再次中断时沿已有记录接续，正常完成且补充用完后将任务从候选中移除。普通提问保留待续接队列。
- [x] **6. 实现 `/resume`。** 空闲时列出当前工作区的历史会话，按最后一条完整记录的时间倒序排列，显示会话 ID、首条用户消息预览和最后记录时间。选中并成功恢复后才切换，显示中断和待核查状态，然后等待输入。取消选择或恢复失败时留在原会话。运行及收尾时提示等当前任务结束再切换。
- [x] **7. 实现 `/exit`。** 空闲时关闭终端输入并退出，空闲时按 `Ctrl+C` 走同一路径。运行中输入 `/exit` 时，先请求取消当前 Run，等待工具及子进程清理、会话记录保存和最终状态输出，再退出。
- [x] **8. 验收并补齐 README。** README 提供 PowerShell 和 Bash 的本地命令安装、启动示例、依赖检查、已验收范围及限制。单条 `--prompt` 的退出码分别是正常结束 `0`、运行失败 `1`、配置或参数错误 `2`、触发运行限制 `3` 和用户取消 `130`。其中 `0` 表示循环正常结束。

**验收 M6-C**

- 通过实际注册的 `FishCode` 验证三个启动参数、参数错误和单条任务退出码。工作区规则原文进入首轮请求，预算超限时报告错误。
- 流式输出期间能追加补充，补充只进入当前 Run。停止及收尾时输入保留为可重发的草稿。
- `/cancel` 和运行时 `Ctrl+C` 后没有活动子进程，已写文件保留，终端可继续输入。`/exit` 等待最终记录保存和输出后退出。
- `/resume` 能切换到当前工作区的历史会话，选择时模型调用和工具执行均为零，恢复后可正常提问。
- 交互启动有历史会话时，在用户选择前不创建新会话。选择旧会话后等待输入，选择 `0` 后创建新会话，取消选择则直接退出。
- `/continue` 只读取当前会话待续接任务的补充，先核查未知操作。续接中断后可以继续，正常完成后重启也不会重复续接。

**验证命令**

~~~bash
node node_modules/vitest/dist/cli.js --run test/config test/session test/cli
npm run check
~~~

**验收记录（2026-11-30）。** Windows 上使用 Node v24.14.0、npm 11.11.0 和 Git Bash。实际注册的命令在 PowerShell 和 Git Bash 中均接受三个参数，并通过本机 SSE 完成单条任务。回归结果与边界见 [Progress.md](Progress.md#m6-c-cli-装配)。

### 上下文命令

- [x] **`/context` 手动查看上下文。** 空闲时由用户触发。有单次主请求的 API 用量就显示最近一次记录，用量随助手消息保存以供重启后读取。两种情况都按当前系统提示词、工具、会话历史和摘要估算剩余输入 token，显示其占可用输入预算的百分比。超预算时剩余为 `0` 并标注。此命令只读，不启动 Run 或压缩。
- [ ] **`/compact` 手动压缩当前会话。** 空闲时选取一个完整消息块边界，调用现有压缩器生成一次摘要。按当前配置重新校验预算和历史版本，成功后保存 checkpoint 并刷新估算基准。失败或取消时继续使用此前已提交的历史和 checkpoint。已有完整消息保留在会话日志中。

## 12. 集成验收、实施节奏与交付

### 12.1 确定性编码闭环

**创建文件：** test/integration/coding-loop.test.ts、resume-session.test.ts；临时创建示例项目及 node:test 校验。

- [x] 用 ScriptedModel 驱动真实 read/edit/write/bash，在临时项目中完成定位→读取→修改→检查失败→修复→检查成功。[编码闭环](test/integration/coding-loop.test.ts)
- [x] 用本地 HTTP/SSE 测试服务连接实际 SDK 和 DeepSeekClient，通过 CLI 验证请求和流式响应。[CLI 测试](test/cli/cli.test.ts)
- [x] 使用 `node --test` 指定测试文件，核对命令输出、退出码、代码差异、工具事件和会话记录。离线闭环校验 8 组工具调用和结果及最终 `run_end`。[编码闭环](test/integration/coding-loop.test.ts)
- [ ] 补齐离线闭环证据的持久化导出。当前命令输出和差异打印到终端，会话 JSONL 随测试目录清理。
- [x] CLI 测试覆盖取消时的 Bash 子进程清理，以及重启后续接时的未知操作核查和待应用补充去重。[CLI 测试](test/cli/cli.test.ts)
- [ ] 新增 `test/integration/resume-session.test.ts`，验证自动压缩、取消、退出后重启并继续同一任务。
  1. 将 `sumPrices` 夹具复制到临时目录。用测试入口启动交互式 CLI 子进程，注入 `ScriptedModel`，执行真实工具。先修复源码，再用一次 Bash 调用产生带唯一标记的长输出。控制输出在工具返回上限以内，缩小测试的输入预算和近期保留量以触发真实自动压缩。由脚本模型返回合法摘要，确认会话 JSONL 已写入完整的 `context_checkpoint`，且覆盖这条长输出。
  2. 将压缩后的首个主模型请求阻塞在可取消的同步点。发送一条补充要求，明确回归测试的断言和单独运行该测试文件的要求。收到“补充已接收”后发送 `/cancel`，等待 `run_end` 后发送 `/exit`。检查源码修复已保留，回归测试文件尚未写入，补充已持久化且仍待应用。
  3. 新进程使用同一个工作区、`FISHCODE_HOME` 和会话 ID 启动。确认打开会话时模型调用次数为零。输入 `/continue` 后，检查第一条请求使用已保存的摘要，保留原任务约束，只带一份待应用补充，并省去已被摘要覆盖的长工具输出。
  4. 由脚本模型调用真实 `write` 和 `bash` 补齐回归测试并运行校验。独立运行原测试和新增回归测试，核对原测试未修改、重启前后源码哈希一致、源码修复只执行一次。检查 JSONL 中工具调用与结果按 ID 配对，续接 Run 的 `continuedFromRunId` 指向被取消的 Run，补充只应用一次，续接 Run 正常结束。全过程在临时目录内断言。
- [x] 离线闭环在临时项目副本中运行，使用固定模型回复和测试凭证。[编码闭环](test/integration/coding-loop.test.ts)

**成功标准：**

1. 目标文件实际修改正确，指定测试退出码为 0。
2. 模型响应、工具调用、文件效果和最终记录能够互相对应。
3. 故障分支明确返回失败/取消/超限，不把任务误标为验证通过。
4. 本地 SDK/SSE、Bash 进程树、会话恢复和上下文压缩的实际运行结果分别列明。
5. 单元测试、集成测试和 npm run check 全部通过；缺失环境导致的跳过明确列为未验收。

**验证命令：** node node_modules/vitest/dist/cli.js --run test/integration；npm run check。最终只在 FishCode 运行以上命令，不运行 Pi 的整仓测试。

**验收记录（2026-12-01）。** Windows 上完整离线回归 26 个文件、522 项通过，`npm run check` 通过。[验收详情](Progress.md#第-12-节编码闭环与真实-deepseek-验收)

### 12.2 真实模型效果验收（独立后续步骤）

- [x] 单独通过真实 DeepSeek CLI 运行 `sumPrices` 小缺陷任务。FishCode、项目测试和独立验收均返回 `0`。核对源码修复、新增回归测试、原测试哈希，以及会话中 6 组配对的工具调用和结果。[终端结果](test/fixtures/coding-loop/result.md)
- [x] 记录首个样本的成功数、运行耗时、用量和会话中的人为输入。当前样本通过 1/1，耗时 8.66 秒，共 15,166 token，会话只记录了初始用户任务。[实测记录](Progress.md#第-12-节编码闭环与真实-deepseek-验收)
- [ ] 扩展到更多固定任务和重复样本，汇总成功数、人工介入、用量及失败原因。

- 单独显式启用真实 DeepSeek；不得由默认测试或启动安装自动触发。
- 准备固定仓库版本、任务、预算和校验器，记录任务成功数/总数、人工介入、耗时、用量及失败原因。
- 工程模拟闭环通过，不等于真实模型已能自主完成相同任务；报告分别陈述。
- 可从“定位代码、修复小缺陷、增加测试、跨文件修改”四类任务开始。
- 后续验证生成完整前后端应用时，增加真实接口、持久化和浏览器端到端校验；目前不宣称已完成。

### 12.3 每个任务的执行节奏

- [ ] 读取本任务涉及的文件和适用规则，核对相邻模块接口。
- [ ] 先写表中验收行为的失败测试，并运行确认失败原因正确。
- [ ] 实现满足该测试的最小功能。
- [ ] 运行对应模块测试并修复问题。
- [ ] 运行 npm run check，检查完整输出。
- [ ] 对照本计划逐项确认验收；证据齐备后勾选，并在 Progress.md 记录日期、环境、命令与结果。
- [ ] 用户要求提交时才显式暂存本任务文件并提交；本计划不要求自动 commit。

### 12.4 阶段完成定义

| 阶段 | 交付结果 |
|---|---|
| A：F0 + M1 + M2 | 有类型的模型调用与工具调度，可用假响应验证 |
| B：M3 + M4 | 四工具、系统提示词与多轮循环，可取消、可补充、可限制、可追查 |
| C：M5 | 长会话可压缩且保留约束、工具配对和思考协议 |
| D：M6 + 集成验收 | CLI 可使用，会话可恢复，确定性编码闭环有证据 |
| E：独立真实验收 | 获得真实 DeepSeek 成功率与成本数据，而非预设指标 |

## 13. 参考实现与资料

以下仅用于理解机制和核对协议；FishCode 的自有接口以本计划为准。

- Pi DeepSeek 接入：E:/Code/pi/packages/ai/src/providers/deepseek.ts
- Pi Chat Completions、思考字段与流式处理：E:/Code/pi/packages/ai/src/api/openai-completions.ts
- Pi 流式事件与最终结果：E:/Code/pi/packages/ai/src/types.ts、E:/Code/pi/packages/ai/src/utils/event-stream.ts
- Pi AgentLoop：E:/Code/pi/packages/agent/src/agent-loop.ts
- Pi Agent 状态、steer 和取消：E:/Code/pi/packages/agent/src/agent.ts
- Pi 工具接口：E:/Code/pi/packages/agent/src/types.ts
- Pi 四工具与可替换底层操作：E:/Code/pi/packages/coding-agent/src/core/tools/
- Pi 系统提示词：E:/Code/pi/packages/coding-agent/src/core/（实施 M4-P 前定位具体文件）
- Pi 压缩实现：E:/Code/pi/packages/coding-agent/src/core/compaction/compaction.ts
- Pi 压缩说明：E:/Code/pi/packages/coding-agent/docs/compaction.md
- [DeepSeek 接入](https://api-docs.deepseek.com/)
- [DeepSeek 工具调用](https://api-docs.deepseek.com/guides/tool_calls/)
- [DeepSeek 思考模式](https://api-docs.deepseek.com/guides/thinking_mode/)
- [DeepSeek Chat Completions](https://api-docs.deepseek.com/zh-cn/api/create-chat-completion/)
- [DeepSeek 错误码](https://api-docs.deepseek.com/quick_start/error_codes/)

实施前核对所选模型当前能力和安装后的 SDK 类型；不要将旧模型标识、上下文窗口或第三方兼容行为当作固定事实。

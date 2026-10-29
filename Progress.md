# FishCode Progress

本文件统一记录各阶段的完成情况、验收证据和执行记录；设计规格与待完成任务见 [Plan.md](Plan.md)。任务编号与 Plan.md 一致，只有证据齐备才记为完成。

## 总览

| 阶段 / 任务 | 状态 | 日期 | 说明 |
|---|---|---|---|
| F0 项目基础、配置入口与共享协议 | 已完成并验收 | 2026-10-28 | 见下方 F0 记录 |
| M1 DeepSeek 客户端首版（原 M1-1 至 M1-6） | 离线实现与验收完成 | 2026-10-29 | 真实 API 未执行 |
| M1-R1 至 M1-R5 修订 | 待实施 | — | 2026-10-29 计划修订新增：官方输出上限默认值、首字/空闲超时、参数 JSON 交由 M2、错误映射表 |
| 配置读取与校验 | 未开始 | — | loadConfig 仍明确返回 config_not_implemented |
| M2—M6、集成验收、真实效果验收 | 未开始 | — | — |

## F0：项目基础、配置与共享协议

**范围（2026-10-28 确认）：** 建立可检查的 TypeScript ESM 项目、配置入口及统一共享协议；只创建 loadConfig 入口，不实现配置读取、校验、模型客户端、工具执行或 AgentLoop；不创建 ScriptedModel、FakeTransport、FakeClock、InMemoryHistory。

**已完成步骤：**

- F0-1 项目清单与忽略规则：确认 Node.js 与 npm 版本；package.json 设置 type=module、engines.node>=22.19.0，启动命令指向 node src/cli/main.ts（M6 前不可运行，README 已注明）；.gitignore 排除 node_modules、.env 及其他凭证文件、会话和日志，保留 .env.example。
- F0-2 依赖：核对 Plan 第 3 节候选版本的发布可用性、Node 兼容性与导出类型，未替换任何候选值；以精确版本和 npm install --ignore-scripts 安装并生成 package-lock.json；阅读 SDK 声明，记录流式响应、取消、超时、重试及传输注入点（见 README.md）。
- F0-3 检查工具：tsconfig.json（strict、NodeNext、noEmit、allowImportingTsExtensions、erasableSyntaxOnly）；biome.json；npm run check 执行 Biome 检查与 tsc --noEmit；vitest.config.ts 限定本地 test 目录、不访问真实 API。
- F0-4 共享协议：按 Plan 第 5.1、5.2 节定义共享类型、Message 与 AgentEvent 判别联合，声明 EventSink、时钟、ContextManager、HistoryStore、SessionStore 接口。
- F0-5 配置入口：defaults.ts 声明配置类型与默认常量；load-config.ts 导入无副作用，调用报告 config_not_implemented；未创建 load-config.test.ts。
- F0-6 测试助手：未创建四个测试助手，后续归属见 Plan 第 5.5 节。
- F0-7 文档：.env.example 列出七个环境变量占位值；README 写明环境、安装与检查命令、默认配置、复用来源和当前能力范围。
- F0-8 阶段验收：见下方记录。

**验收记录（2026-10-28）：** Windows、Node v24.14.0、npm 11.11.0；七个精确版本直接依赖实际安装，npm ls --depth=0 和 npm run check 均退出 0，Biome 检查 13 个文件，TypeScript 无错误、警告或提示。临时编译验收核对 19 组协议及 14 类事件 payload 的全部字段；Node 入口验收确认声明可导入、默认值一致、loadConfig 不读取传入环境变量并明确拒绝，不创建配置文件。忽略规则、未创建文件范围及独立只读审查均已核对；git diff --check 通过，无 Git 提交。临时脚本不纳入项目测试；当时无行为测试，未计作测试通过。

**已执行验证命令：** npm ls --depth=0；npm run check；临时入口/字段类型验收；git check-ignore；git diff --check；git status --short。

**未验收：** Node 22 与其他操作系统。

## M1：DeepSeek 客户端首版

**已完成步骤（2026-10-29）：**

- M1-1 接口与配置取值：types.ts 定义 ModelClient.generate、ModelRequest、ModelResponse、GenerateOptions（signal 与增量回调）；defaults.ts 将模型限定为 deepseek-flash、deepseek-v4-pro，reasoningEffort 扩为 low/high/max，默认 Flash，maxRetries 改为 0。
- M1-2 请求适配：先写 adapter.test.ts；实现消息、工具声明（不含 execute）、thinking.type、reasoning_effort、max_tokens 映射；携带 tools 时回传所有历史助手消息的 reasoning_content；用量映射到 TokenUsage，未知值为 null。
- M1-3 唯一流式请求路径：测试内注入 fetch，验证凭证/配置传递、模型名称、stream=true、SDK maxRetries=0；非法模型请求前被拒绝；每次 generate 最多一次请求。
- M1-4 内部累积与增量：中文分片、正文与思考交错、同片段双字段、多工具参数交错；按 index 累积工具调用；最终返回完整 ModelResponse。
- M1-5 结束、取消与超时：重复调用 ID、未知结构、缺失字段、缺少结束标记、length、过滤和服务端中断；用户取消与单次请求超时（requestTimeoutMs=120000，覆盖整个流）；所有路径清理计时器与监听器；429、401、连接失败、流中断均无自动重发。
- M1-6 离线验收：见下方记录。

**离线验收记录（2026-10-29）：** 两个指定测试文件共 64 项通过（适配器 24 项、客户端 40 项）；使用实际 SDK 与本地 fetch/字节流响应验证中文分片、工具交错、用量、无重试、取消和完整请求超时。回调收尾取消、观察者阻塞和异常终止块用量保留的 4 项回归测试先失败后通过。npm run check 退出 0，Biome 检查 18 个文件，TypeScript 无错误、警告或提示；git diff --check 通过。Windows、Node v24.14.0、npm 11.11.0。审查发现的问题已修复，最终由执行者自查；未执行构建、收费请求或 Git 提交。

**已执行验证命令：** node node_modules/vitest/dist/cli.js --run test/model/adapter.test.ts test/model/deepseek-client.test.ts；npm run check；git diff --check。

**真实 API：** 未执行。手动测试步骤见 README.md 的“添加真实 API 并手动测试”；本地 .fishcode/deepseek-smoke.ts 已准备并通过单独类型检查，只在用户执行命令时调用真实 API，被 Git 忽略且不属于默认测试。

**未验收：** 真实 DeepSeek 请求；Node 22 与其他平台。

**已知待修订（2026-10-29 计划评审）：** 首版的 maxOutputTokens 固定为 8192，与官方思考模式默认值（64K/128K）不符；超时覆盖整个流，长推理会被误杀；参数 JSON 在 M1 解析并整体拒绝，与 M2 的职责冲突；length 等结束原因未按错误映射表分类。对应修订任务为 Plan.md 的 M1-R1 至 M1-R5。

## 计划修订记录

| 日期 | 修订内容 |
|---|---|
| 2026-10-29 | 按 DeepSeek 官方文档修改 maxOutputTokens 默认值；超时拆分为首字超时与流空闲超时；参数 JSON 解析统一归模块二；新增第 5.3 节错误映射表；新增 M4-P 系统提示词任务；重排章节编号（审查重点并入 4.2，原第 13、14 节改为第 12、13 节）；验收记录迁入本文件 |

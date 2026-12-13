# FishCode Progress

本文件统一记录各阶段的完成情况、验收证据和执行记录；设计规格与待完成任务见 [Plan.md](Plan.md)。任务编号与 Plan.md 一致，只有证据齐备才记为完成。

## 总览

| 阶段 / 任务 | 状态 | 日期 | 说明 |
|---|---|---|---|
| F0 项目基础、配置入口与共享协议 | 已完成并验收 | 2026-10-28 | 见下方 F0 记录 |
| M1 DeepSeek 客户端首版（原 M1-1 至 M1-6） | 离线实现与验收完成 | 2026-10-29 | 真实 API 未执行 |
| M1-R1 至 M1-R4 修订 | 离线实现与验收完成 | 2026-10-29 | 见下方 M1 修订记录 |
| M1-R5 真实冒烟测试 | 已完成 | 2026-10-30 | Flash 与 Pro 两轮工具调用均通过；思考增量已在 Pro 上实际验证 |
| 配置读取与校验 | 已实现并通过离线验收 | 2026-11-30 | 覆盖配置优先级、凭证、文件与预算校验 |
| M2-A Map 注册表与统一调用管线 | 已完成并验收 | 2026-11-02 | 48 项工具运行时测试通过；全量回归共 137 项通过 |
| M2-B 有上限的批量执行器 | 已完成并验收 | 2026-11-02 | 44 项批量测试通过；工具运行时共 92 项、联合离线回归共 181 项通过 |
| M3-F 工具共用底层能力 | 已实现，Windows 已验收 | 2026-11-20 | 平台测试 18 项、联合离线回归 199 项通过；POSIX 待实测 |
| M3-R 只读文本工具 | 已实现并验收 | 2026-11-22 | Read 测试 18 项通过，含示例文档；联合离线回归 217 项通过 |
| M3-B Bash 命令工具 | 已实现，Windows Git Bash 已验收 | 2026-11-22 | Bash 测试 20 项、联合离线回归 238 项通过 |
| M3-E Edit 局部编辑工具 | 已实现并验收 | 2026-11-22 | Edit 测试 19 项通过，含示例文档；联合离线回归 257 项通过 |
| M3-W Write 整文件写入和工具装配 | 已实现并验收 | 2026-11-24 | Write 与注册测试 15 项、联合离线回归 272 项通过 |
| M4-P 系统提示词 | 已实现并通过离线验收 | 2026-11-25 | 系统提示词测试 12 项、联合离线回归 284 项通过 |
| M4-L 主循环与历史 | 已实现并通过离线验收 | 2026-11-25 | AgentLoop 新增测试 13 项，联合离线回归 297 项通过 |
| M4-C 运行限制、主动取消和清理 | 已实现并通过离线验收 | 2026-11-25 | 新增 14 项测试，联合离线回归 311 项通过 |
| M4-S 仅 steer 的输入队列 | 已实现并通过离线验收 | 2026-11-26 | 新增 10 项测试，联合离线回归 321 项通过 |
| M4-E 统一事件和最终结果 | 已实现并通过离线验收 | 2026-11-26 | 新增 11 项测试，联合离线回归 332 项通过 |
| M5-T TokenEstimator 子任务 | 已实现并通过离线验收 | 2026-11-28 | 混合估算与 usage 基准；新增 60 项测试，联合回归 392 项通过 |
| M5-T 上下文组装、预算和消息分组 | 已实现并通过离线验收 | 2026-11-29 | 新增 33 项测试，联合回归 425 项通过 |
| M5-C 单次摘要生成 | 离线与真实冒烟通过 | 2026-11-29 | 17 项压缩器测试通过。用户实测 `deepseek-flash` 单次摘要消耗 850 token |
| M5-I Loop 集成、取消和检查点提交 | 已实现并通过离线验收 | 2026-11-29 | 新增 10 项测试，联合回归 457 项通过 |
| M6-J、M6-R、M6-C | 已实现，Windows 离线验收通过 | 2026-11-30 | 会话存储、恢复和 CLI 装配 |
| 第 12.1 节确定性集成验收 | 编码闭环通过，部分验收待补 | 2026-12-01 | 522 项离线回归通过。待补压缩后重启续接的集成用例和离线原始证据导出 |
| 第 12.2 节真实模型效果验收 | 首个任务通过 | 2026-12-01 | DeepSeek CLI 完成 `sumPrices` 小缺陷修复，当前样本 1/1 |
| M7-A 共用控制层跑通逐行 CLI | 已实现，待验收 | 2026-12-13 | 见下方 M7-A 记录；未提交 |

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

**已知待修订（2026-10-29 计划评审，已由下方 M1 修订完成）：** 首版的 maxOutputTokens 固定为 8192，与官方思考模式默认值（64K/128K）不符；超时覆盖整个流，长推理会被误杀；参数 JSON 在 M1 解析并整体拒绝，与 M2 的职责冲突；length 等结束原因未按错误映射表分类。对应修订任务为 Plan.md 的 M1-R1 至 M1-R5。

## M1 修订（M1-R1 至 M1-R5）

**完成内容（2026-10-29）：**

- M1-R1 输出上限：`ModelConfig.maxOutputTokens` 改为 `number | null`，`MODEL_DEFAULTS.maxOutputTokens=null`；defaults.ts 新增 `defaultMaxOutputTokens(thinking, effort)`（disabled 8192、low/high 65536、max 131072）与 `MAX_OUTPUT_TOKENS_LIMIT=393216`。适配器未指定时按实际思考模式取默认值（摘要请求强制关闭思考，因此未给上限时为 8192），显式值超出 1—393216 以 config_error 拒绝。
- M1-R2 超时：`requestTimeoutMs` 由 `firstChunkTimeoutMs`（120000）与 `streamIdleTimeoutMs`（60000）替代，ModelConfig、DeepSeekClientOptions、MODEL_DEFAULTS 同步。客户端同一时刻只运行一个计时器：发起请求前启动首字计时器，每收到一个分片暂停计时，处理完该分片（包括等待观察者回调）后启动空闲计时器。两种超时都中止传输，错误为 `timeout`、retryable=true、`details.timeoutKind` 为 first_chunk / stream_idle。SDK `timeout` 取值同 firstChunkTimeoutMs，只覆盖等待响应头的阶段；它触发的 APIConnectionTimeoutError 同样映射为 first_chunk。不设整个流的总时长超时。
- M1-R3 工具参数：移除 argumentsJson 的 JSON.parse 与对象检查，只校验结构（tool_calls 结束原因、index 从 0 连续、ID/名称非空、ID 不重复）；空字符串、非法 JSON、数组等原样返回。
- M1-R4 错误分类：errors.ts 新增 output_truncated、content_filtered、provider_overloaded；客户端新增 abortFailure、finishFailure、httpFailure，按 Plan 第 5.3 节映射；本地请求参数与构造参数错误统一为 config_error，并在 details.field 中记录字段名。Plan 第 5.3 节补充了“其他 4xx / 5xx”两行，对应实现中的兜底分支。
- 文档：README 的能力说明、配置字段、环境变量与手动测试排错说明已同步；.env.example 中 DEEPSEEK_MAX_OUTPUT_TOKENS 改为可选（注释掉）；本地 .fishcode/deepseek-smoke.ts 与 README 中的同名示例改为仅在设置该变量时传入 maxOutputTokens。

**测试变更：** 先修改测试并运行，37 项按预期失败（新默认值、config_error、错误映射、原样返回参数、首字/空闲超时及构造参数校验）；实现后全部通过。适配器新增各思考状态默认值、显式覆盖、上限边界、摘要默认值、`none` 强度被拒绝等用例。客户端用例调整如下：
- 原“请求截止时间”用例改为首字超时（fetch 挂起、已收响应头但无分片两种情况）和流空闲超时；
- 新增“总时长超过两个阈值但分片持续到达时正常完成”和“慢观察者不计入空闲时间”；
- 原“阻塞观察者在截止时间后返回”改为“阻塞观察者不触发超时，用户取消后释放”；
- 原“非法参数 JSON 被拒绝”改为原样返回；
- HTTP 状态与结束原因按映射表逐行断言 code 与 retryable。

**离线验收记录（2026-10-29）：** `node node_modules/vitest/dist/cli.js --run test/model/adapter.test.ts test/model/deepseek-client.test.ts` 共 89 项通过；`npm run check` 退出 0，Biome 检查 18 个文件，TypeScript 无错误；`git diff --check` 通过；本地冒烟脚本单独执行 `tsc --ignoreConfig --noEmit --strict ...` 退出 0。未调用真实模型，未执行构建，未提交 Git。

**行为说明：** 等待观察者的时间不计入超时，所以永不返回的观察者会让 generate 一直等待，直到用户取消；model_end 在流结束后发出，此时也不再有超时。观察者隔离由 M4-E 的事件发布器负责。

**未验收：** Node 22 与其他平台；思考内容的真实流式输出（见下方 M1-R5 记录）。

## M1-R5：真实 DeepSeek 冒烟测试

**执行（2026-10-30）：** 用户在本机 PowerShell 运行 `node .fishcode/deepseek-tools-smoke.ts`（Windows、Node v24.14.0）。Key 只放在当前终端的环境变量里，未写入文件或对话。参数：deepseek-flash，thinking=enabled，reasoningEffort=high，max_tokens 未设置（按默认值应为 65536），声明一个 read 工具。

| 轮次 | 结果 | 耗时 | 首个增量 | 用量（输入 / 输出 / 合计；缓存命中 / 未命中） |
|---|---|---|---|---|
| 1：请求读取文件 | finishReason=tool_calls；1 个 read 调用，参数 `{"path": "src/magic.ts"}` 是合法 JSON | 1279 ms | 无增量事件 | 332 / 40 / 372；0 / 332 |
| 2：回传助手消息与工具结果 | finishReason=stop；回答 `4721`，与假文件内容一致 | 1566 ms | 1552 ms | 395 / 3 / 398；256 / 139 |

**结论：** 协议层验收通过。工具调用在流中累积完整，toolCallId 关联正确；第 2 轮带工具回传助手消息时没有返回 400；用量字段齐全（usageIncomplete=false），第 2 轮的前缀缓存命中 256 个 token。两轮合计 770 个 token。按官方单价计算的金额没有核实，未记录。

**待核查：** 两轮的 reasoningContent 都是 0 字，也没有任何思考增量。第 1 轮连正文增量都没有，工具参数也只出现在最终结果里（客户端目前不为参数发布增量）。本地模拟 SSE 服务验证过：同一客户端能正确累积 `delta.reasoning_content` 并发布 reasoningContent 增量，字段名与官方文档一致。可能的原因有两个：一是 Flash 对这种简单请求没有输出思考内容；二是请求体里的 thinking 字段没有生效。脚本已加诊断开关 `DEEPSEEK_SMOKE_DEBUG=1`，会输出实际发送的 model、thinking、reasoning_effort、max_tokens 和请求字段名，以及原始流中每个 delta 字段的片段数和字数；不会输出 Key 或消息正文。用该开关再运行一次，并换用较难的问题或 deepseek-v4-pro，即可区分是哪种原因。

**诊断复测（2026-10-30，DEEPSEEK_SMOKE_DEBUG=1）：** 两个模型的实际请求都包含 `thinking: {type: "enabled"}`、`reasoning_effort: "high"`、`max_tokens: 65536` 和 tools，说明 M1-R1 的默认值生效、思考参数也确实发了出去。

| 模型 / 轮次 | 原始流 reasoning_content | 客户端累积 | 结果 | 耗时 | 用量（输入 / 输出 / 合计；缓存命中 / 未命中） |
|---|---|---|---|---|---|
| Flash / 1 | 2 个片段，0 字 | 0 字，0 次增量 | tool_calls，参数合法 | 2515 ms | 332 / 40 / 372；128 / 204 |
| Flash / 2 | 4 个片段，0 字 | 0 字 | stop，`4721` | 497 ms | 395 / 3 / 398；256 / 139 |
| Pro / 1 | 24 个片段，77 字 | 77 字，22 次增量 | tool_calls，参数合法 | 1409 ms（首个增量 863 ms） | 395 / 68 / 463；0 / 395 |
| Pro / 2 | 4 个片段，0 字 | 0 字 | stop，`4721` | 631 ms | 486 / 3 / 489；384 / 102 |

**结论：** 客户端行为正确。Pro 第 1 轮原始流中的 77 字思考内容被完整累积；22 次增量与 24 个片段的差额是空字符串或 null 片段，客户端按设计不发布空增量。Flash 两轮和 Pro 第 2 轮的原始流里虽有 reasoning_content 字段，但内容为空，说明是服务端在这些简单请求上没有输出思考，不是参数没生效或客户端解析遗漏。Pro 第 1 轮的思考内容在第 2 轮被回传，请求没有返回 400，验证了带工具时回传 reasoning_content 的路径。

**后续注意：** 即使开启思考，reasoningContent 也可能为空或 null。M4 的 Loop、M6 的界面以及测试都不能假定每轮必有思考内容；回传时空值按现有适配器规则发送空字符串。复测共消耗 770 + 952 = 1722 个 token（首次运行另有 770 个 token），金额未核实。

## M2-A：Map 注册表与统一调用管线

**范围（2026-11-02 验收）：** 实现注册、参数准备和单次工具执行；不含 M2-B 批量调度、M3 真实工具或 M4 AgentLoop。共享协议、依赖和模型客户端保持原状。

**已完成步骤：**

- [x] `registry.ts`：Map 注册表；拒绝重名与四个内置工具名之外的名称；注册时编译 TypeBox Schema，闭包保留 Schema 与执行参数的类型对应关系，不使用 any。
- [x] `getModelTools()` 只导出 toolName、description、parametersSchema；Schema 使用快照，修改原始定义或导出声明不会改变注册时的校验规则。
- [x] `prepare-call.ts`：`prepareToolCall()` 唯一解析 argumentsJson，拒绝空字符串、非法 JSON、null、数组、标量及 Schema 不符；不转换类型或补入默认值，校验错误提供模型可读说明与结构化详情。
- [x] `executePreparedToolCall()` 执行准备好的调用；`runToolCall()` 组合准备与执行。beforeToolCall 在实际执行阶段调用，返回 allowed 决策，拒绝时附 reason；实际执行后等待 afterToolCall 完成。
- [x] 普通失败保留工具返回的状态、日志证据和真实副作用；执行抛错但未报告结果时保守标记 unknown/unknown，不重试。钩子异常抛出携带真实结果的 ToolPipelineError，持久化失败保留 persistence_error 分类，其他钩子异常使用 internal_error。
- [x] 执行前及前置钩子返回后检查取消；未启动结果为 not_started/none，已启动操作等待工具清理，不覆盖已成功完成的结果。钩子接收快照，避免误改实际参数或执行事实。
- [x] 独立只读审查发现的两个问题先通过回归测试复现再修复：异步前置钩子期间外部修改准备参数造成批准与执行不一致；structuredClone(Error) 丢失 AppError 分类字段。执行入口现立即快照调用，错误按共享字段复制为普通对象。异步后置钩子的等待测试经临时移除 await 验证能发现提前返回。

**验收记录（2026-11-02）：** Windows、Node v24.14.0、npm 11.11.0；注册表测试 7 项、调用管线测试 35 项，共 42 项通过。工具运行时与模块一联合离线回归为 4 个文件、131 项通过；npm run check 退出 0，Biome 检查 22 个文件，TypeScript 无错误。测试全部使用内存工具，不访问真实 API、不执行实际文件或 Bash 工具。未执行构建、依赖安装或 Git 提交。

**已执行验证命令：** `node node_modules/vitest/dist/cli.js --run test/tool-runtime`；`node node_modules/vitest/dist/cli.js --run test/tool-runtime test/model/adapter.test.ts test/model/deepseek-client.test.ts`；`npm run check`。

**代码审查后修订（2026-11-02）：** 针对 CR 的前三项问题先补测试再修复。

- [x] 管线校验工具返回值：status 与 error 自相矛盾（success 带 error，非 success 无 error）时降级为 unknown/unknown，details 记录工具上报的 status。
- [x] 注册表拒绝根类型不是 object 的参数 Schema（config_error）。
- [x] 参数未经校验即进入 execute 记为 error/none（工具未启动，startedAt=null）。
- [x] 共享协议新增可选字段 `ToolDefinition.readOnly`（默认 false）：声明只读的工具抛出异常记为 error/none，Run 可继续；未声明的工具仍保守记为 unknown/unknown。Plan 第 5.2 节字段表、5.3 节错误映射表及 M3-R、M3-W 已同步，read 实现时必须声明 `readOnly: true`。
- 复测：工具运行时测试 48 项（注册表 8、调用管线 40），全量 137 项通过；`npm run check` 退出 0。

**未验收：** M2-B 并发、批次事件与队列取消；真实文件/进程工具；Node 22 与其他操作系统。

## M2-B：有上限的批量执行器

**范围（2026-11-02）：** 在 `fishcode-m2` 分支新增 `src/tool-runtime/execute-batch.ts` 和 `test/tool-runtime/execute-batch.test.ts`，复用 M2-A；不修改共享协议、模型客户端或依赖，不实现真实工具或 AgentLoop。

**已完成步骤：**

- [x] `executeBatch(registry, calls, context, options?)` 支持 sequential/parallel；默认 parallel、maxConcurrency=4。任一已注册工具声明 sequential 时整批串行，即使该项参数错误也遵守声明。
- [x] 派发前检查模式、正安全整数并发上限及整批重复 toolCallId；拒绝时所有输入按位置返回 not_started/none，不进入钩子或发布工具事件。
- [x] 按输入顺序准备全部参数，先发布准备错误，再以有上限的工作池执行合法调用。普通参数错误、前置拒绝、只读工具异常与已报告的普通工具失败不终止其他合法调用。
- [x] tool_end 按调用管线完成顺序发布，outcomes 按原始输入顺序返回；观察者接收结果快照。批次 error 只记录首次停止派发的错误，普通工具失败保留在各自 outcome。
- [x] 用户取消、未知副作用或基础设施错误停止派发，等待已启动管线、工具清理和异步事件回调；只有用户取消会通过信号通知已启动调用；未启动调用补齐终态。内部失败不修改调用方的 AbortController，不自动重试工具或事件。
- [x] 结果进入 afterToolCall 时即检查未知副作用和停止条件，避免异步结果记录期间其他工作者继续派发。补测先复现 B 报告 unknown、后置钩子阻塞、A 完成后仍启动 C 的竞态，再修复；后续钩子错误保留最早的未知副作用错误。
- [x] 覆盖并发上限 2/默认 4、整批串行、B/A 事件与 A/B 结果、重复 ID 零执行、取消中清理、准备异常、前后置钩子和观察者失败、正反时序的首错稳定及父信号监听器释放。独立只读审查无阻塞发现，提出的首错逆序与监听器覆盖建议均已补齐。

**代码审查后修订（2026-11-02）：** 先补测试复现、再修复三项停止语义问题（7 项新测试在旧实现上均失败）。

- [x] 去掉批次内部 AbortController：工具与钩子只接收调用方信号，触发停止的调用的 afterToolCall 拿到未中止的信号，可正常记录未知副作用。
- [x] 未知副作用、钩子或观察者失败只停止派发，不再中止其他正在运行的调用。
- [x] 只有调用方取消或结果副作用未知（status/sideEffectStatus 为 unknown）才停止整批；工具自报的 cancelled、internal_error、persistence_error 作为该调用的普通失败，Run 继续。

**验收记录：** Windows、Node v24.14.0、npm 11.11.0；批量测试 44 项通过，工具运行时合计 92 项；与模块一联合离线回归为 5 个文件、181 项通过。`npm run check` 退出 0，Biome 检查 24 个文件，TypeScript 无错误；所有测试使用内存工具和可手动释放的 Promise，不调用真实 API。未执行构建、依赖安装或 Git 提交。

**已执行验证命令：** `node node_modules/vitest/dist/cli.js --run test/tool-runtime/execute-batch.test.ts`；`node node_modules/vitest/dist/cli.js --run test/tool-runtime`；`node node_modules/vitest/dist/cli.js --run test/tool-runtime test/model/adapter.test.ts test/model/deepseek-client.test.ts`；`npm run check`。

**未验收：** M3 真实文件和进程的终止清理；M4 事件序号、工具启动计数和历史写入；Node 22 与其他操作系统。

## M3-F：工具共用的底层能力

**范围（2026-11-20）：** 在 `fishcode-m3` 分支新增六个 `src/platform` 模块与 `test/tools/workspace.test.ts`。先运行新增测试，确认因平台模块尚不存在而失败，再实现并复测。

- 路径解析检查规范化路径和真实路径；新文件从最近存在的父路径解析。宿主可提供额外读写根，进程工作目录限于工作区。
- 文件后端支持读句柄和排他创建；同文件队列使用解析后的路径，调用方将读取到写入放在同一个队列操作中。
- 进程使用显式 executable、argv 和环境变量，分别消费 stdout 与 stderr。超时和取消等待终止操作与输出关闭。Windows 使用 Git Bash 发现与 `taskkill /T`，POSIX 使用独立进程组。
- 输出截断保留 UTF-8 边界，按完整行给出续读位置，或附上调用方提供的完整日志路径。流式采集和日志落盘分别在 M3-R、M3-B 接入。

**验收记录：** Windows、Node v24.14.0、npm 11.11.0。平台测试 18 项通过（包含真实 Git Bash 的授权子目录与两路输出，以及 Windows 父子进程清理），联合离线测试 199 项通过，`npm run check` 退出 0。未调用真实 API。

**验证命令：** `node node_modules/vitest/dist/cli.js --run test/tools`；`node node_modules/vitest/dist/cli.js --run test/tools test/tool-runtime test/model`；`npm run check`。

**未验收：** POSIX 进程树与路径的实际行为、最低支持版本 Node 22。Windows 清理使用父 PID 定位进程树，提前脱离或父进程已退出的后代无法保证覆盖。工作目录检查属于应用约束，不能限制 Bash 命令自身的文件访问。

## M3-R：只读文本工具

**范围（2026-11-22）：** 在 `fishcode-m3` 分支新增 `src/tools/read.ts` 和 `test/tools/read.test.ts`。先运行新增测试，确认因 Read 模块尚不存在而失败，再实现并复测。

- 复用 M3-F 的工作区文件访问和输出截断，按 8 KiB 分块读取并解码。偏移之前只计行数，不保存正文，达到输出限制后停止读取。返回正文以外的路径和续读提示不计入正文限额。
- 换行按 LF 或 CRLF 计数，支持文件开头的 UTF-8 BOM。拒绝已扫描数据中的非法 UTF-8 和 NUL。超长首行返回可显示的前缀，`nextOffset` 为 `null`。
- 通过模块二的注册表与调用管线运行测试，覆盖参数校验、页边界、字节限额、空文件、读取权限异常和取消。直接读取 [GUIDE_AIR_001.md](test/fixtures/read/GUIDE_AIR_001.md)，确认第 3、4 行的类型和标题，以及从第 5 行续读的版本号。

**验收记录：** Read 测试 18 项通过，示例定向测试 1 项通过，联合离线回归 217 项通过，`npm run check` 退出 0。

**验证命令：** `node node_modules/vitest/dist/cli.js --run test/tools/read.test.ts`；`node node_modules/vitest/dist/cli.js --run test/tools/read.test.ts -t GUIDE_AIR_001`；`node node_modules/vitest/dist/cli.js --run test/tools test/tool-runtime test/model`；`npm run check`。

## M3-B：Bash 命令工具

**范围（2026-11-22）：** 在 `fishcode-m3` 新增 `src/tools/bash.ts` 和 `test/tools/bash.test.ts`。先运行新增测试，确认因 Bash 模块尚不存在而失败，再实现并复测。修正一处旧的 Read 示例路径，使它与已移动的夹具一致。

- 从工作区根目录串行执行 Bash，默认超时 120 秒，调用参数上限 600 秒。子进程仅继承必要环境变量，项目变量可由宿主显式传入。工作目录是执行起点，命令的文件访问仍取决于宿主权限。
- 按流独立解码 stdout/stderr，再按收到文本的顺序合并。默认保留末尾 32 KiB、最多 2000 行，日志写入工作区的 `.fishcode`。日志可用 Read 分页读取，宿主如配置外部日志目录，需为该目录配置读写授权。
- 模块二通过可选的 `onUpdate` 发布带调用 ID 的 `tool_update`。进度是节流后的输出预览，异步观察者积压时以最终结果补足。进程退出证据和日志分别记录，普通非零退出仍允许执行后续调用。
- 创建日志文件属于已发生的副作用。命令超时、取消或运行器异常时保留输出和日志，命令副作用尚无法确认时返回 `unknown`。Windows Git Bash 结合 MSYS 和 Windows 进程关系清理，覆盖 Windows 进程表中已失去直接父进程的 `sleep.exe`。

**验收记录：** Windows 真实 Git Bash 下 Bash 测试 17 项通过，联合离线回归 235 项通过，`npm run check` 退出 0。已验证非零退出码、截断日志可读、超时与取消清理及默认不传入 DeepSeek API Key。

**验证命令：** `node node_modules/vitest/dist/cli.js --run test/tools/bash.test.ts`；`node node_modules/vitest/dist/cli.js --run test/tools test/tool-runtime test/model`；`npm run check`。

**未验收：** POSIX 的实际进程树行为、Node 22。已脱离可追踪进程组或父子关系的后台进程仍超出当前清理机制的保证。

**后台进程清理修复（2026-11-22）：** Bash 启动后先等 stdin 放行。运行器按 Windows PID 查到 Bash 的 MSYS PID 和独立进程组后才执行命令，清理时即使组长已退出，也能用保存的进程组找到后台进程。启动阶段取消会关闭放行管道，用户命令不执行。

新增三项回归。旧实现中，Bash 先退出、后台进程继续持有管道的超时和取消用例均等了约 9.3 秒。修复后两条用例分别约 2.6 秒和 0.8 秒返回，并验证了后台 PID 已退出；第三条确认启动阶段取消时未执行用户命令。Windows 下联合离线回归 238 项及 `npm run check` 通过。

## M3-E：Edit 局部编辑工具

**范围（2026-11-22）：** 在 `fishcode-m3` 新增 `src/tools/edit.ts`、`test/tools/edit.test.ts`，在平台文件访问层加入可供 Write 复用的同目录替换操作。先运行测试确认 Edit 模块尚不存在，再实现并复测。

- 所有匹配以同一份原文为准，某项零匹配、多匹配或区间重叠时，整次修改失败。验证成功后倒序拼接，路径别名共用按真实路径排队的读、改、写过程。
- 仅统一 LF 和 CRLF 的匹配表示，保留 BOM 和未修改区域的原始换行。混合换行文件新增文本使用所在位置的换行风格，文本相同的替换不写文件。
- 同目录临时文件关闭后复查目标路径和文件版本，再替换原文件。提交前取消会清理临时文件；提交后取消保留已写入事实；清理失败报告副作用未知。文件版本复查可发现常见外部写入，校验和提交之间仍存在竞态。
- 测试使用 [GUIDE_AIR_001.md](test/fixtures/read/GUIDE_AIR_001.md) 的临时副本，将 `version: v1.0` 改为 `version: v1.1`，将四号小节标题改为「选购注意事项」。将返回的差异重放到原文后与副本逐字一致，原夹具未修改。

**验收记录：** Windows 上 Edit 测试 19 项、示例定向测试 1 项、联合离线回归 257 项通过，`npm run check` 退出 0。

**验证命令：** `node node_modules/vitest/dist/cli.js --run test/tools/edit.test.ts`；`node node_modules/vitest/dist/cli.js --run test/tools/edit.test.ts -t GUIDE_AIR_001`；`node node_modules/vitest/dist/cli.js --run test/tools test/tool-runtime test/model`；`npm run check`。

## M3-W：Write 整文件写入和工具装配

**范围（2026-11-24）：** 在 `fishcode-m3` 新增 `src/tools/write.ts`、`src/tools/index.ts` 和 `test/tools/write.test.ts`。先运行新增测试确认因工具装配模块尚不存在而失败，再实现并复测。

- Write 与 Edit 共用按真实路径排队的文件操作。新建前解析授权路径，创建缺失的父目录后再次检查，再排他打开文件。现有文件默认保留，显式允许覆盖时复用同目录受控替换。
- 文件或父目录已创建时，后续失败仍记录已产生的副作用。递归创建失败且无法确认已创建目录时报告未知，写入失败时不猜测已写入字节数。
- 装配入口只注册 read、bash、edit、write。只有 read 是只读并可并行，其余三个要求串行。
- 实际调用 Write 创建 [test.md](test/fixtures/write/test.md)，写入 68 字节。重复写入返回 `file_exists`，通过 Read 读回三行原文。自动化用例在临时工作区复现相同相对路径。

**验收记录：** Windows 上 Write 与注册测试 15 项、联合离线回归 272 项通过，`npm run check` 退出 0。

**验证命令：** `node node_modules/vitest/dist/cli.js --run test/tools/write.test.ts`；`node node_modules/vitest/dist/cli.js --run test/tools test/tool-runtime test/model`；`npm run check`。

## M4-P：系统提示词

**范围（2026-11-25）：** 在 `fishcode-m4` 新增 `src/agent/system-prompt.ts`、`test/agent/system-prompt.test.ts` 及快照文件。先运行测试确认模块不存在而失败，再实现并复测。

- `buildSystemPrompt` 为纯函数，只返回正文字符串；SystemMessage 的 messageId 与 createdAt 由 AgentLoop 包装时提供，避免与“不读时钟、不生成随机 ID”冲突。
- 段落以标签分隔：environment、tools、coding_rules、reporting、priority、project_rules；项目规则放在最后以利于前缀缓存。
- 工具名校验为四工具的非空不重复子集，按固定顺序输出；未注册工具的专属指引一并省略。
- 补充了计划外但源自已实现行为的指引：不用 bash 改文件、不运行常驻命令、edit 失败后重读、截断日志可 read、结果未知先核实。

**验收记录：** Windows 上系统提示词测试 12 项、联合离线回归（test/tools、tool-runtime、model、agent）284 项通过，`npm run check` 退出 0。未调用真实模型；提示词对真实模型行为的效果留待 12.2 验收。

**验证命令：** `node node_modules/vitest/dist/cli.js --run test/agent/system-prompt.test.ts`；`node node_modules/vitest/dist/cli.js --run test/tools test/tool-runtime test/model test/agent`；`npm run check`。

## M4-L：主循环与历史

**范围（2026-11-25）：** 在 `fishcode-m4` 新增 [AgentLoop](src/agent/agent-loop.ts)、[多轮测试](test/agent/agent-loop.test.ts)、[脚本模型](test/helpers/scripted-model.ts)和[内存历史](test/helpers/in-memory-history.ts)。

- 同会话活动 Run 互斥。初始用户消息只追加一次。每轮在已提交历史前放入同一条系统消息，调用上下文管理器后，将消息和结构化工具声明传给模型。
- 完整的助手工具调用提交后才执行。并行工具事件按完成顺序发布，工具结果和消息按原调用顺序写回，通过 `toolCallId` 配对。
- 普通工具失败随历史进入下一轮。模型断流、未知副作用和关键历史写入失败会结束 Run。断流后的半成品不入历史，已发生的编辑不重放，未配对的历史在补齐前不再发给模型。
- 每轮检查默认模型轮次上限。根据可注入的 steer 接口在下一轮前应用补充，正常回答后同步检查并关闭空队列，再保存最终结果。

**验收记录（Windows）：** 六轮用例以脚本模型驱动真实 Read、Edit 和批量工具执行器，在临时工作区完成读取、首次修改、模拟 Bash 检查失败、再次修改、模拟 Bash 检查通过和最终回答。新增 AgentLoop 测试 13 项，联合离线回归 12 个测试文件共 297 项通过，`npm run check` 退出 0。

**接续范围：** M4-C 补齐工具额度、时长检查和主动取消，M4-S 实现实际的补充队列和回执，M4-E 完善事件发布。上下文压缩由 M5 接入，真实会话存储与恢复由 M6 接入，真实模型效果按第 12.2 节独立验收。

**验证命令：** `node node_modules/vitest/dist/cli.js --run test/agent test/tools test/tool-runtime test/model` 和 `npm run check`。

## M4-C：运行限制、主动取消和清理

2026-11-25 在 `fishcode-m4` 增加 [RunControl](src/agent/run-control.ts) 和[假时钟](test/helpers/fake-clock.ts)，通过 [AgentLoop](src/agent/agent-loop.ts) 接入会话级控制。

- 每个活动 Run 有独立的状态、额度计数和取消信号。轮次上限阻止发起下一轮模型请求，时长上限由单调时钟在检查点判定。主动取消可以中止正在等待的操作。
- 批次准入按请求调用数检查剩余额度。工具通过最终参数校验并启动时才扣额度。整批超额或在派发前取消时，为已提交的调用保留配对的 `not_started` 结果。
- `cancel(sessionId, runId)` 同步标记停止并触发信号。旧 Run 在已启动操作清理、工具结果写回和最终记录处理期间继续持有会话槽位。完成收尾后释放，旧 runId 无法取消新 Run。
- 模型超时与工具致命错误在确定后同步报告。首个停止原因保留，工具仍单独记录实际副作用。取消后的最终记录写入失败可在 `error.details.additionalErrors` 查看。

**Windows 离线验收**

- 新增 [RunControl 单测](test/agent/run-control.test.ts) 4 项和 [AgentLoop 集成测试](test/agent/agent-loop.test.ts) 10 项。覆盖假时钟超限、主动取消、已提交调用配对、整批工具额度以及工具清理和最终记录期间的会话互斥。
- 更新模型和工具回归测试，验证首字超时在资源清理前报告，最终参数校验失败时不会记录工具启动。
- 联合离线回归 13 个测试文件共 311 项通过，`npm run check` 退出 0。模型测试使用脚本模型或注入本地传输。

验证命令为 `node node_modules/vitest/dist/cli.js --run test/agent test/tools test/tool-runtime test/model` 和 `npm run check`。实际 steer 队列和统一事件发布器分别由 M4-S、M4-E 接续。CLI 取消入口由 M6 接入。

## M4-S：仅 steer 的输入队列

2026-11-26 在 `fishcode-m4` 新增 [SteerInbox](src/agent/steer-inbox.ts)，在 [AgentLoop](src/agent/agent-loop.ts) 接入实际的每 Run 队列与 `steer(sessionId, runId, content)` 回执。

- 接收入口同步入队。AgentLoop 在安全检查点或收尾时发布 `steer_queued` 并串行写入接收记录。处理队列快照时，先把补充按接收顺序写为用户消息，再读取历史并准备下一轮请求。
- 最终回答后同步检查队列。队列有输入时继续运行，空队列则先关闭接收，再等待最终记录写入。取消、失败或超限会将未应用的已接收补充写入最终结果。
- 用户消息 ID 按 `steer:<steerId>` 生成。用户消息已提交但关联记录写入失败时，该消息仍可按 ID 核对。实际队列入口已覆盖停止和收尾拒绝，CLI 草稿保留随 M6-C 接入。

**Windows 离线验收**

- 新增 [队列单测](test/agent/steer-inbox.test.ts) 2 项和 [AgentLoop 集成测试](test/agent/agent-loop.test.ts) 8 项，并将最终回答期间接收补充的既有用例切换到真实队列。集成测试直接断言下一轮模型请求中的消息顺序和次数，并验证收尾拒绝、未应用补充与写入失败边界。
- Agent 专项 49 项通过，联合离线回归 14 个文件共 321 项通过，`npm run check` 退出 0。

联合回归命令为 `node node_modules/vitest/dist/cli.js --run test/agent test/tools test/tool-runtime test/model`。

## M4-E：统一事件和最终结果

2026-11-26 在 `fishcode-m4` 新增 [EventPublisher](src/agent/event-publisher.ts)，由 AgentLoop 为每个 Run 单独创建。

- 发布器同步分配 `seq` 并复制事件负载，再按入队顺序异步交给观察者。观察者抛错、拒绝或超过默认 1 秒的等待上限时记录诊断，模型、工具和历史写入继续按各自的控制逻辑运行。
- 工具通过最终参数校验并实际启动时产生 `tool_start`。并行工具的结束事件保留完成顺序，历史中的工具结果仍按原调用顺序提交。
- AgentLoop 在最终历史写入完成或报告写入失败后，将最终 `RunResult` 随 `run_end` 入队，同时关闭发布器。迟到的回调会被忽略，已经入队的事件始终携带所属 Run 的 `runId`。调用方可以先收到运行结果，观察者随后收到结束事件。
- 发布器接受压缩事件协议。实际压缩与事件源由 M5-I 接入。

**Windows 离线验收**

- 新增 [事件发布器单测](test/agent/events.test.ts) 4 项和 [AgentLoop 集成测试](test/agent/agent-loop.test.ts) 7 项。覆盖并发事件顺序、观察者异常和阻塞、负载隔离、工具实际启动、旧 Run 回调，以及正常、失败、取消和超限路径的结束记录。
- 联合离线回归 15 个文件共 332 项通过，`npm run check` 退出 0。回归命令为 `node node_modules/vitest/dist/cli.js --run test/agent test/tools test/tool-runtime test/model`。

## M5-T：TokenEstimator 子任务

2026-11-28 在 `fishcode-m5` 新增 [估算器](src/context/token-estimator.ts)、[测试](test/context/token-estimator.test.ts)和[实验夹具](test/fixtures/context/token-estimation.json)。本次只完成估算器；M5-T 的上下文组装、预算检查与消息分组，以及 M5-C/I 的摘要和 Loop 接线仍待实现。

**实现方案：**

- 固定混合公式为 `ceil((6 × Han码点数 + 3 × 其他码点数) / 10)`，按 Unicode 码点遍历；不 trim、不改换行、不做规范化。使用整数权重避免浮点取整误差；不提供可替换 tokenizer 接口，不新增依赖。
- `estimateTextTokens` 估算文本；`estimateMessageTokens` 汇总正文、助手思考、全部工具名称及原始参数后一次取整。工具结果和摘要按消息正文计入。工具声明只序列化模型可见的 name/description/parameters 结构，不统计执行函数与运行时字段。
- `TokenEstimator.estimate` 返回总量、来源、usage 基准和估算增量。`observe` 接收正常且完整的主请求响应，以单次 `inputTokens + outputTokens` 建立基准，不再累加 cacheHit/cacheMiss，也不使用 Run 累计用量。调用方必须在助手消息提交后传入对应的原始请求快照；快照尚不含该响应。
- 基准保存覆盖消息数、末条助手 ID、SHA-256 前缀指纹及用量，不缓存历史正文。指纹绑定会话、checkpoint、模型、思考配置、工具声明和消息内容。前缀匹配时只估算新增工具结果、用户/steer 等尾部消息；旧内容、参数、关联 ID、schema 或配置变化后全量回退。
- `invalidate` 用于成功压缩后的显式失效。摘要请求始终全量估算且不计工具声明，摘要响应不覆盖主请求基准；失败、截断和缺失/非法 usage 也不覆盖有效基准。压缩后需等待新的主请求响应建立新基准。
- 思考文本始终估入，即使当前适配器在没有工具声明时省略它。消息角色、工具关联 ID 和聊天模板分隔符等协议开销没有另设固定估值。usage 是已完成请求的提供方计数，`usage-plus-tail` 仍是下一请求的近似，不能标记成精确计数。

**本地分词实验及选型依据：**

本次实现复用此前同日实验的原文与分词计数，并以实际 TypeScript 实现核对全部 58 条文本，结果全部一致。实验使用 `E:\deepseek_v4_tokenizer\deepseek_v4_tokenizer`，通过 `AutoTokenizer.from_pretrained(..., local_files_only=True, trust_remote_code=False)` 加载，以 `encode(text, add_special_tokens=False)` 作为文本实际 token 数；同时核对 `tokenizers.Tokenizer.from_file` 的编码结果。两条路径使用相同后端，交叉检查只验证加载一致性。

- 环境：Python 3.13.2、transformers 5.24.1、tokenizers 0.23.3；随机种子 20261128。
- tokenizer.json SHA-256：`89085f12ef79460ac5f66d1119325ddfc694b4ab209d80bbd81d35f081dc9614`。
- tokenizer_config.json SHA-256：`841f8cf146e3f0ad1082594a31f68ecf7608c20467ef355081333d85bbaeb1cb`。
- 58 条样本由 17 条实际 FishCode 材料、17 条合成常规场景、5 条中文比例控制、12 条压力和 7 条边界样本组成；另有 3 条长文本放大实验。合成段落存在重复，样本不代表生产流量分布，未据此拟合系数。
- 对照算法为 `ceil(JS UTF-16 length / 4)`。混合方案中“其他码点一律按 0.3”是工程约定，官方中英文近似不构成对 emoji、其他语言等的保证。

34 条常规样本（17 条实际材料 + 17 条合成场景）的实际 token 合计 27197：

| 指标 | 直接 /4 | 混合方案 |
|---|---:|---:|
| 估算合计 | 20681 | 27421 |
| 加权绝对误差 | 27.19% | 13.49% |
| 平均绝对百分比误差 | 28.73% | 18.43% |
| 合计有符号误差 | -23.96% | +0.82% |
| 低估样本 | 28/34 | 13/34 |
| 低估超过 10% | 26/34 | 7/34 |
| 最大低估比例 | 64.55% | 34.45% |

加权绝对误差为 `sum(abs(估算 - 实际)) / sum(实际)`，不会让高低估相互抵消；平均绝对百分比误差逐样本等权。全部 57 条非空样本的加权绝对误差分别为 46.93% 和 36.44%；12 条压力样本分别为 69.88% 和 64.12%。空串实际和估算均为 0，不参与百分比统计。

| 代表文本 | 本地分词实际 | 直接 /4 | 混合方案 |
|---|---:|---:|---:|
| FishCode 系统提示词 | 996 | 498 | 885 |
| read 工具声明 | 153 | 121 | 162 |
| read.ts 源码 | 1605 | 1336 | 1658 |
| 中文正文 | 328 | 149 | 345 |
| 中文思考 | 760 | 340 | 774 |
| 滚动摘要 | 396 | 182 | 366 |
| 英文正文 | 309 | 429 | 515 |
| 密集数字 JSON | 2040 | 1184 | 1421 |
| 随机 Base64 | 2873 | 1024 | 1229 |
| 生僻汉字 | 2160 | 280 | 528 |

长文本中的中文 FAQ ×20、日志 ×5、Base64 ×8，混合方案分别低估 10310、2424、13153 token，因此固定 2048 余量不足以保证不超窗。采用混合方案是因为本组中文/代码场景误差较小，不代表每种文本都更准确。未采用额外 Unicode 字节补偿方案，也不保留运行时切换 tokenizer 的扩展接口。

usage 与压缩实验使用离线模拟，未调用 API：基准 2370，加上实际 934 token 的新中文工具结果，实际总量 3304；usage 加 /4 得 2744，usage 加混合估算得 3026。压缩后的模拟新上下文实际 1848，重新全量估算为 /4 的 1224、混合的 1861；压缩前基准必须失效，摘要调用用量不能直接成为新主上下文基准。

完整实验原文、逐条结果、哈希和报告保存在 `C:\Users\lenovo\.codex\visualizations\2026\11\27\01a21b7e-f82b-77c2-9264-29fc3a277479\token-study-20261128\` 的 cases.json、results.json、verification.json 和 report.txt。仓库夹具冻结其中 10 条文本及实际分词、混合估算、直接 /4 三组计数；覆盖中文、英文、思考、摘要、schema、代码、数字 JSON、Base64、生僻字和官方短例，默认测试不需要上述外部目录或 Python。

**实验边界：** 本地 chat_template 在实验中忽略 tools 和 reasoning_content，不能据此精确计算线上完整请求。简单模板例子的正文合计 12、渲染后 17 也不能推广成固定消息开销。tokenizer 配置中的 model_max_length=16384 不作为在线模型窗口依据。预算与安全余量仍由后续 ContextManager 实现，服务端超窗沿用 context_error 策略；当前估算器不保证请求一定能进入窗口。

**Windows 离线验收：**

- 先写测试并确认因估算器模块不存在而失败，再实现。新增 60 项测试覆盖码点、空白、逐消息取整、系统/历史/思考/工具字段、usage 增量、缓存不重复计算、模型/会话/schema/历史变化、摘要隔离、显式失效和非法响应。
- 10 条固定实验回归验证实现与实验一致；比较断言同时保留中文改善、Base64 明显低估及英文高估的证据，不把粗估包装成精确计数。
- 估算器专项 60 项通过；联合离线回归 16 个测试文件共 392 项通过；`npm run check` 退出 0，Biome 检查 56 个文件，TypeScript 无错误。另用临时脚本核对原实验全部 58 条文本，混合估算全部一致。
- 验证命令：`node node_modules/vitest/dist/cli.js --run test/context/token-estimator.test.ts`；`node node_modules/vitest/dist/cli.js --run test/context test/agent test/model test/tool-runtime test/tools`；`npm run check`。
- 未运行真实模型 API、构建或 Git 提交；本次结果不代表 M5-T 整体、压缩或 Loop 集成已经完成。

## M5-T 上下文组装、预算和消息分组

2026-11-29 在 `fishcode-m5` 新增 [消息分组](src/context/message-blocks.ts)和[上下文管理器](src/context/manager.ts)。AgentLoop 的启动校验也复用同一套工具配对规则。每轮 `prepare` 与 `generate` 共用模型、思考配置、输出上限和工具声明。

- 工具结果按调用顺序紧接助手，整体组成一个块。已有 checkpoint 必须落在合法块尾。上下文按系统提示词、已有摘要、未覆盖历史的顺序组装，保留用户输入、steer、助手思考和工具参数原文。
- `prepare` 用本次有效输出上限计算输入预算。系统提示词、摘要、历史和工具声明参与估算。内容超预算时用完整块选择压缩候选边界，并返回 `context_error`。配置非法时保留 `config_error`，两种失败均发生在模型调用前。实际生成摘要和提交 checkpoint 归 M5-C/I。
- 已提供的主请求 usage 在前缀匹配时参与估算。已有新 checkpoint 则触发全量重估。通过 Loop 从响应记录 usage 的接线归 M5-I。

Windows、Node `v24.14.0`、npm `11.11.0` 离线验收通过。新增 9 项消息分组、21 项 Manager 和 3 项 AgentLoop 测试。联合回归 `node node_modules/vitest/dist/cli.js --run test/context test/agent test/model test/tool-runtime test/tools` 共 18 个文件、425 项通过。`npm run check` 退出 0，Biome 和 TypeScript 均通过。模型调用由脚本模型和本地模拟传输验证。

## M5-C 单次摘要生成

2026-11-29 在 `fishcode-m5` 新增 [压缩器](src/context/compactor.ts)和[离线测试](test/context/compactor.test.ts)。`Compactor.summarize` 验证快照和覆盖边界，对旧摘要与未覆盖前缀进行整体预算检查。符合预算时只生成一次摘要并返回草稿和用量。请求失败、取消或摘要不合格时，保留可获得的用量与原快照。主请求复算和 checkpoint 提交归 M5-I。

压缩器新增 17 项测试，上下文与模型联合离线回归 `node node_modules/vitest/dist/cli.js --run test/context test/model` 共 199 项通过，`npm run check` 通过。 [运行说明](README.md#手动验证-m5-c-摘要)

据用户提供的真实冒烟输出，`deepseek-flash` 在快照版本 8 上执行一次摘要，覆盖至 `answer`。估算输入 500 token，预算 12288 token，服务端返回输入 511、输出 339、总计 850 token，缓存命中 0，usage 完整。该样本的输入估算低 11 token，约 2.2%。

七个摘要段落完整。摘要保留“公开接口保持原样”的约束，以及合成历史中的 `npm run check`、退出码 1 和 `ERR_CHECKPOINT_MISSING`，并将修复和重新验证列为待办。本次只验证单次摘要草稿，Loop 接线与 checkpoint 提交仍归 M5-I。

## M5-T/C 按完整块在 Run 内切分

在单个尚未结束的 Run 中，大工具输出以前会被整条待响应工具链的保留规则挡住。Manager 现在把待响应用户输入和 steer 单独保留并计入预算，较早的完整工具块可进入摘要。Manager 与 Compactor 共用覆盖点校验，切点可以在一组工具结果之后。使用新 checkpoint 重建请求时，已覆盖的待响应用户原文只插入一次，近期工具块整体按原顺序保留。

两项回归测试在旧实现上均失败，修复后通过。联合离线回归共 20 个文件、447 项通过，`npm run check` 通过。

## M5-I Loop 集成、取消和检查点提交

同一个 Run 的下一次主请求超预算且有合法切点时，AgentLoop 使用固定快照生成摘要，独立复算主请求预算，再按历史版本提交 checkpoint。提交后重新读取历史并应用摘要期间入队的 steer。取消、超时、摘要失败、复算超预算或版本冲突都经过对应的停止路径。

会话的主请求 usage 只在完整助手消息写入后记录，摘要预览与其他会话的估算不影响这个基准。摘要的实际调用进入 `modelAttemptCount` 和 Run 用量，且不占主模型 `maxTurns`。成对的压缩事件记录覆盖结果、前后估算和实际用量。

新增 1 项 Manager 和 9 项 AgentLoop 测试，覆盖主请求与摘要请求的顺序、提交前预算检查、版本冲突、失败用量、取消、时长上限及 steer 恰好应用一次。联合离线回归 20 个文件、457 项通过，`npm run check` 通过。验证使用内存 `HistoryStore` 和脚本模型。真实 API 的单次摘要验收见 M5-C。

## M6-R 尾部半行与未配对工具调用

2026-11-29 完成两项恢复行为。

- 读取或续写时遇到半行，先校验截至最后一个换行的完整记录，再将原文件按字节另存为同目录的 `<sessionId>.jsonl.<UUID>.bak`。备份刷新成功后才将活动日志截至最后一个换行。测试覆盖中文字符只写了一部分、备份刷新失败、并发读取和直接续写。[JSONL 存储](src/session/jsonl-store.ts)
- 新 Run 开始前，恢复器按原调用顺序、Run 和调用 ID 核对助手消息与已保存的工具消息。末批缺结果时补写状态为 `unknown` 的工具消息，保留原助手消息和已有结果。涉及 edit/write 时第一条提示为“先读取当前文件确认状态”。重复恢复保持相同日志，冲突会阻止 Run 启动。[恢复逻辑](src/session/recovery.ts)

Windows 离线回归通过 23 个测试文件、486 项测试。`npm run check` 通过，Biome 检查 71 个文件，TypeScript 无错误。测试使用真实临时 JSONL 和脚本模型，验证恢复过程没有启动工具、没有再次修改目标文件，恢复事件先于 `run_start`。[恢复测试](test/session/recovery.test.ts)

## M6-R 恢复验收

2026-11-30 完成剩余四项。恢复结果已可供 M6-C 的 `/continue` 使用。

1. 版本错误报告行号和实际值。用只有 `schemaVersion` 改为 2 的完整助手条目验证：AgentLoop 返回 `persistence_error`，没有发布 `run_start`，模型请求和工具派发均为零，日志字节保持原样。
2. `SessionRecovery.interruptedRunIds` 列出缺少结束记录的 Run。`unappliedSteers` 按原接收顺序返回待处理补充及来源 Run。用稳定的用户消息 ID 判断实际应用，并从 Run 收尾列表补回缺少接收记录的补充。普通新 Run 报告恢复状态，不将旧补充加入模型请求。孤立、重复及关联不符的 Run 记录会阻止恢复。
3. 将第二条 checkpoint 写到一半后重新打开会话。测试验证读取的历史版本、原始消息和上一份完整 checkpoint，并实际组装模型上下文，确认使用旧摘要和后续原文。
4. `<sessionId>.jsonl.recovery.json` 保存每次备份的文件名、时间、原始大小和保留位置。测试完成两次修复后启动独立 Node 进程读取最新备份，并核对旁路文件的两次记录。诊断写入失败时保留活动日志。当前单进程 CLI 使用进程内队列；多进程同时写入同一会话所需的跨进程锁列为遗留事项。

Windows 全部离线回归 23 个文件、497 项通过；`npm run check` 通过，Biome 检查 72 个文件，TypeScript 无错误。[恢复测试](test/session/recovery.test.ts)

## M6-C CLI 装配

2026-11-30 完成 `FishCode` 命令、三个启动参数、配置加载、工作区规则、终端交互和会话命令。旧任务的续接关系写入 `run_start`，重启后可找到同一任务的待用补充，并跳过已完成的续接。未知的文件修改在续接前读取当前文件，历史调用作为恢复上下文。

- PowerShell 与 Git Bash 使用隔离的 npm 前缀安装本地入口。缺参数值均返回 `2`；使用三个完整参数连接临时 SSE 服务均返回 `0`。
- 离线测试覆盖项目规则超预算、流式补充、收尾草稿、退出码、历史会话切换、跨重启续接和真实 Bash 子进程清理。联合回归 **25 个文件、521 项通过**，`npm run check` 通过。[CLI 测试](test/cli/cli.test.ts) · [配置测试](test/config/load-config.test.ts)
- M6-C 实测环境为 Windows、Node v24.14.0、npm 11.11.0、Git Bash。Node 22 和原生 POSIX 待验收。`/context` 与 `/compact` 仍在 Plan 的后续任务中。

## 第 12 节编码闭环与真实 DeepSeek 验收

2026-12-01 在 Windows 上核对离线闭环和用户提供的真实 API 运行结果。

- **离线闭环通过。** 9 轮固定模型回复驱动真实 CLI 执行 8 次工具调用。基线暴露漏算首项，第一次修改触发原数组被改变的回归失败，第二次修改后项目测试与独立验收各 3 项通过。JSONL 中的 8 组调用与结果配对，最终记录为 `model_stop`。完整离线回归 26 个文件、522 项通过，`npm run check` 通过。[编码闭环](test/integration/coding-loop.test.ts)
- **真实 DeepSeek 首个样本通过 1/1。** 终端记录显示 FishCode 退出码为 `0`。核对临时项目的实际修改，`sum-prices.mjs` 对完整数组求和，新增回归测试检查输入不变，原测试与独立验收文件的哈希与夹具一致。独立复跑项目测试及验收各 3 项通过，两个进程的退出码均为 `0`。[终端结果](test/fixtures/coding-loop/result.md) · [独立验收](test/fixtures/coding-loop/acceptance/verify.mjs)
- **真实 Run 记录。** `run_end` 显示 `model_stop`，6 次模型请求，6 次工具调用及结果按 ID 配对。耗时 8.66 秒，输入 14,451 token，输出 715 token，共 15,166 token。输入缓存命中 11,264 token，未命中 3,187 token。日志仅有初始用户任务。Bash 原始日志显示内部 `node --test` 返回 `EXIT=0`。原始 JSONL 和 Bash 日志位于 [终端结果](test/fixtures/coding-loop/result.md) 所示的临时目录。
- **待验收。** 离线原始证据导出、压缩后重启续接的集成用例，以及更大范围的真实模型任务。模型及端点的具体值由启动配置确定，本次会话 JSONL 只提供运行和用量证据。


## M7-A：共用交互控制层与逐行 CLI

2026-12-13 在 fishcode-m7 分支实现 Issue #3，按 Issue 验收标准推进，不按 Plan.md。待用户验收，未提交。

- **控制层。** 新增 src/interaction/controller.ts（InteractionController），统一处理命令分发、菜单选择、会话切换与工作区归属校验、运行启停与取消、补充、草稿、模型与推理强度偏好；只通过 InteractionUi 返回结构化输出，不读写终端（ADR-0001）。命令帮助、退出码和续接核查移到 src/interaction/commands.ts，启动参数解析移到 src/cli/arguments.ts。
- **逐行界面。** src/cli/line-ui.ts 把结构化输出渲染为原有文本；src/cli/main.ts 只负责装配、readline 与信号。单次 --prompt 直接调用任务循环，沿用文本输出和退出码。
- **测试。** 以 runCli 为入口，原有 38 项 CLI 用例全部通过；新增 2 项：未知命令与空行、--session 指向另一工作区返回 2。全量离线回归 26 个文件 549 项通过，tsc 通过。
- **npm run check。** 失败项均为本次之前已存在、与 M7-A 无关：.sandcastle/main.ts 与 test/fixtures/coding-loop 下 3 个 .mjs 的格式问题。src 与 test/cli 的 biome 检查通过。
- **待办。** 代码评审结果见对话；未提交、未推送、未关闭 Issue。

## 计划修订记录

| 日期 | 修订内容 |
|---|---|
| 2026-11-29 | M5-T/C 允许当前 Run 未最终回答时压缩其较早的完整工具块。待响应用户输入与 steer 单独保留原文并参与预算。 |
| 2026-11-29 | M5-C 改为单次摘要。完整材料超预算时直接返回错误。新增独立的 DeepSeek 冒烟入口，默认测试使用脚本模型或本地模拟传输。 |
| 2026-11-29 | M5-T 将主请求参数传入 `prepare`，复用历史配对规则，并通过超预算错误返回待压缩边界。M5-C/I 接续摘要生成、usage 观察与 checkpoint 提交。 |
| 2026-11-28 | M5-T 固定采用 Han 0.6 / 其他码点 0.3 的混合估算与有效单次主请求 usage 基准，移除可替换 tokenizer 方向；明确文本/消息/schema 计数、前缀失效与摘要隔离。新增离线实验夹具和误差证据，仅完成估算器子任务；M5-I 补充实际请求快照、observe 与 checkpoint 失效的接线要求。 |
| 2026-11-25 | M4-P 改为由 buildSystemPrompt 返回字符串，再由 AgentLoop 包装 SystemMessage。补充工具名校验与固定顺序、平台和 Shell 字面量类型及优先级段。按工具条目格式验收工具清单。 |
| 2026-11-02 | ToolDefinition 新增可选 readOnly；第 5.3 节补充工具异常、返回值矛盾和未校验参数三行；M2-A 补充根 Schema 与返回值校验；M3-R、M3-W 要求 read 声明 readOnly: true |
| 2026-10-29 | 按 DeepSeek 官方文档修改 maxOutputTokens 默认值；超时拆分为首字超时与流空闲超时；参数 JSON 解析统一归模块二；新增第 5.3 节错误映射表；新增 M4-P 系统提示词任务；重排章节编号（审查重点并入 4.2，原第 13、14 节改为第 12、13 节）；验收记录迁入本文件 |

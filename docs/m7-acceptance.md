# FishCode M7 终端验收

2026-12-17 在 Windows 上验收 [父规格 #2](https://github.com/yuyu0w0/FishCode/issues/2)、[刷新与故障恢复 #16](https://github.com/yuyu0w0/FishCode/issues/16) 和 [集成验收 #17](https://github.com/yuyu0w0/FishCode/issues/17)。使用 Node.js 24.14.0、Git for Windows 2.49.0、pi-tui 1.4.0。

## 离线复验

本次检查中 `test/fixtures/coding-loop` 的三个 `.mjs` 文件使用 LF。Windows 上若 Git 自动转换为 CRLF，Biome 会报告换行差异。可用 `git ls-files --eol -- "*.mjs"` 核对工作区的 `w/lf`，新克隆时可用 `git -c core.autocrlf=false clone -b fishcode-m7 https://github.com/yuyu0w0/FishCode.git` 保留仓库换行。

在 FishCode 仓库根目录运行以下命令。第一条检查格式、代码规范与类型，第二条单独复验编码任务，第三条覆盖 Vitest 配置中的全部离线目录。模型使用脚本或本机服务，文件读写和 Bash 在临时工作区实际执行。

```powershell
npm run check
node node_modules/vitest/vitest.mjs run test/integration/coding-loop.test.ts
node node_modules/vitest/vitest.mjs run test/config test/model test/tool-runtime test/tools test/agent test/context test/session test/cli test/integration --maxWorkers=4
```

检查通过，最终全量回归中 32 个文件的 636 个测试全部通过。追加回归时，Bash 执行中提交 `/exit` 的用例曾超过 20 秒时限。单独复跑约 2.1 秒通过，随后全量复跑也通过。未调整时限，未确定该次超时原因。下表按父规格列出证据。

| 场景 | 入口 | 实测结果 |
| --- | --- | --- |
| 启动矩阵 | [CLI](../test/cli/cli.test.ts) | 首次配置结束后交还输入，默认进入 TUI。已验证新建、选择、取消、指定会话和工作区。逐行、单次、管道、重定向成功时均返回 0，配置错误返回 2。分片密钥未出现在输出中。 |
| 持续输入 | [流式回答](../test/cli/tui-stream.test.ts) | 80 次增量和连续按键分别测量刷新次数，按耗时折算 30 FPS 并给首尾留两帧余量。缩窄再放宽后完整回答只出现一次，多行中文仍能在原光标处插入文字。旧会话正文、用量和压缩结果未进入新会话。 |
| 真实工具闭环 | [编码任务](../test/integration/coding-loop.test.ts)、[工具卡片](../test/cli/tui-tools.test.ts) | TUI 补全 `@src/sum-prices.mjs`，首次请求只含引用。定位、读取、写测试、第一次编辑、检查失败、重读、再次编辑、检查成功共 8 次调用，记录一一配对。并行读取、超限日志、未启动、取消和未知副作用均有覆盖。 |
| 补充与收尾 | [工具卡片](../test/cli/tui-tools.test.ts)、[输入](../test/cli/tui-input.test.ts) | Bash 第二次预览覆盖第一次，重叠的第一行只出现一次。补充在模型请求中只应用一次。取消等待清理，拒收草稿可重发或续接，退出保留已写文件。 |
| 补全与引用 | [路径](../test/cli/tui-paths.test.ts)、[引用](../test/cli/tui-references.test.ts) | 目录范围、模糊排序、20 项上限、忽略项、越界链接、取消、中文空格和字面 `@` 均通过。13 行窗口保留编辑器及首尾选项。Bash 参数及旧会话路径语义保持不变。 |
| 恢复与续接 | [恢复](../test/cli/tui-resume.test.ts) | 最近 50 条边界保留并行工具整组，独立恢复 100 条去重输入。压缩写入后取消、重启，显式续接前请求数为零。再次中断后共 1 个检查点、1 条工具结果和 3 条应用记录，文件仍为 `v1`。未知修改先核查。 |
| 设置与用量 | [CLI](../test/cli/cli.test.ts)、[输入](../test/cli/tui-input.test.ts) | 跨项目偏好、环境覆盖、保存失败、预算拒绝、旧会话估算、缓存和历史隔离通过。压缩用例中累计输入 9,600、输出 70，最近主请求为 1,600 和 20。 |
| 终端故障 | [CLI](../test/cli/cli.test.ts)、[流式回答](../test/cli/tui-stream.test.ts) | 初始化失败释放终端，仅回退一次。流式输出、按键和退出写入失败均返回 1。写入文件后断开时保存取消记录，重开保留文件且未请求模型。 |
| 单项行为 | [路径引用](../test/cli/tui-references.test.ts)、[输入](../test/cli/tui-input.test.ts)、[工具](../test/cli/tui-tools.test.ts)、[恢复](../test/cli/tui-resume.test.ts) | 新旧路径语义、快捷键、乱序完成事件、并行分组边界通过。能从入口观测的行为直接用集成测试核对。 |

编码任务在 TUI 和 `--prompt` 各跑一次。初始求和得到 3，预期 5。第一次修复使用 `shift()`，新增回归测试发现原数组被修改，退出码为 1。改为直接对完整数组求和后退出码为 0。独立重跑项目测试和 [外部验收](../test/fixtures/coding-loop/acceptance/verify.mjs) 各通过 3 项，原测试内容未变。

## Windows Terminal 实机

版本 1.25.3131.0。独立窗口运行 `runCli` 和真实 `ProcessTerminal`，输入、输出均为 TTY。使用脚本模型固定读取 100 行文本，下一次任务等待取消。通过 Windows 按键、UI Automation 可见文本、剪贴板和控制台 API 验证。

| 操作 | 观察结果 |
| --- | --- |
| 中文输入法键入 `nihao` 并按空格，Ctrl+J 后粘贴两行 | 首轮发现终端把粘贴换行送成单独的 CR。修复后屏幕和模型请求均为三行，依次是“你好”“测试甲”和带两个前导空格的“乙”。仅提交一次。 |
| Ctrl+O 展开 Read，再将窗口从 120×30 缩至 54×14 | 显示第 100 行，缩放后仍可再次折叠并输入。 |
| Ctrl+Shift+PageUp 原生翻页，再翻回并用标记模式选择复制 | 首个可见编号由 95 变为 81。剪贴板含 100 条编号文本，含首尾两条。 |
| 运行中 Ctrl+C，回到空闲后 Ctrl+D | 模型收到取消信号，显示 cancelled，退出码 0。标准输入退出原始模式，控制台报告光标可见，退出后按键及回车能读到完整一行。 |

## 真实 DeepSeek

独立调用官方 `deepseek-flash`，关闭思考，使用模拟终端和临时项目。限定工具为目标源文件的 Read、Edit 和 `node --test`。模型依次调用这三个工具，修复漏算首项，返回 `model_stop`，独立重跑项目测试退出码为 0，终端已释放。四次请求合计输入 7,998 Token，其中缓存命中 5,632，输出 244，合计 8,242。未查询账单金额。

真实 API 仅验证上述修复任务。故障注入、强制压缩、重复中断与重试由离线测试覆盖。Windows Terminal 实机操作使用脚本模型，未对其他终端或输入法做兼容性结论。

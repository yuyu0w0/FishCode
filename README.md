<h1 align="center">FishCode🐟</h1>

<p align="center"><strong>一个在终端运行的编码 Agent，能读写文件、执行命令，并保存可继续的会话。</strong></p>
<p align="center">
  <a href="./package.json"><img alt="最低运行版本 Node.js 22.19.0" src="https://img.shields.io/badge/Node.js-%E2%89%A5%2022.19.0-376449?style=flat-square"></a>
  <a href="https://www.typescriptlang.org/"><img alt="TypeScript 7.0.2" src="https://img.shields.io/badge/TypeScript-7.0.2-3178C6?style=flat-square"></a>
</p>
<p align="center">
  <a href="#快速开始">快速开始</a> · <a href="#终端交互">终端交互</a> · <a href="#工作原理">工作原理</a>
</p>


FishCode 是用 TypeScript 实现的单 Agent 编码 CLI。它能读写工作区文件、执行 Bash 命令，并把工具结果交给模型继续处理。会话保存在本机，之后可以重新打开，接着处理上次的任务。

## 快速开始

### 交给 Agent 安装

把下面这段话复制给能操作终端的 Agent（例如 Claude Code、Codex），它会克隆仓库、装好依赖，并把 `FishCode` 注册成全局命令。

```text
请在这台电脑上安装 FishCode，让我能在任意项目目录输入 FishCode 启动。项目来自 GitHub：https://github.com/yuyu0w0/FishCode.git

1. 检查 Git、Node.js 和 npm。Node.js 需要 22.19.0 或更新版本；版本不够时先告诉我，不要自行升级系统环境。Windows 上执行 Bash 工具还需要 Git Bash。
2. 本机已有 FishCode 的克隆就直接用；没有就克隆到一个专门的目录，不要放进我平时工作的项目里。
3. 进入克隆目录，运行 npm ci --ignore-scripts 安装依赖。
4. 在克隆目录注册全局命令：PowerShell 执行 npm install --global --offline --ignore-scripts (Get-Location).Path，Bash 或 WSL 执行 npm install --global --offline --ignore-scripts "$PWD"。不要运行依赖的生命周期脚本。
5. 离开仓库目录，用 Get-Command FishCode 或 command -v FishCode 确认命令路径，再运行 FishCode --workspace（不带目录），应提示缺少参数并返回退出码 2。若 PowerShell 拦截 .ps1，改用 npm.cmd 和 FishCode.cmd 重试。
6. 完成后告诉我克隆路径、命令路径和每一步的验证结果。如果全局注册失败，说明原因，并在克隆目录用 npm start -- --workspace 验证同样的入口检查。

首次使用时我会在自己的终端里输入 DeepSeek API Key，安装验证不需要 Key。
```

### 手动安装

准备 Git、Node.js **22.19.0 或更新版本**（含 npm）和 [DeepSeek API Key](https://platform.deepseek.com/)。Windows 上执行 Bash 工具需要 Git Bash。在 WSL 中使用时，在 WSL 内安装并运行 Node.js 和 npm。

```sh
git clone https://github.com/yuyu0w0/FishCode.git
cd FishCode
npm ci --ignore-scripts
npm start
```

已有克隆时，在仓库根目录从 `npm ci` 开始。首次交互启动时，按本机终端的提示输入 Key。看到 `FishCode>` 后，可以先让它阅读刚克隆的项目。

```text
找到 FishCode 的 CLI 入口，说明我输入的一条消息怎样进入 Agent 循环，并列出关键文件。
```

<details>
<summary>在其他项目中运行，或把 FishCode 注册为全局命令</summary>

从 FishCode 的克隆目录启动时，用 `--workspace` 指定要操作的项目。

```sh
npm start -- --workspace "../my-project"
```

要在任意项目目录输入 `FishCode`，先在克隆目录注册一次。

**PowerShell**

```powershell
npm install --global --offline --ignore-scripts (Get-Location).Path
Get-Command FishCode
```

**Bash / WSL**

```bash
npm install --global --offline --ignore-scripts "$PWD"
command -v FishCode
```

全局命令链接到克隆目录。注册后，进入目标项目目录并运行 `FishCode`。如果找不到命令，用 `npm prefix -g` 查看全局前缀，将前缀目录（Windows）或前缀下的 `bin` 目录（macOS、Linux、WSL）加入 `PATH`。如果 PowerShell 拦截 `.ps1`，可改用 `npm.cmd` 和 `FishCode.cmd`。

## 终端交互

例如，让 FishCode 修复一个函数后，才想起还要保留原有测试。任务运行时直接输入「保留原测试，另加一个回归用例」，FishCode 会将补充排队，并在应用时给出提示。任务已进入收尾阶段时，这条输入会留在当前终端作为草稿，空闲后可以重发。

| 命令 | 作用 |
| --- | --- |
| `/help` | 查看全部交互命令、可用参数和功能说明。 |
| `/resume` | 选择当前工作区的历史会话并显示已保存的问答。启动时已有历史会话也会提示选择，输入 `0` 可新建。 |
| `/continue` | 续接当前会话里最近的未完成任务。FishCode 会先核查结果未知的文件操作，再处理原任务留下的补充。 |
| `/model` | 空闲时打开模型菜单。输入编号或名称选择，也可直接输入 `/model deepseek-v4-pro`。 |
| `/effort` | 空闲时打开推理强度菜单，可选 `low`、`high`、`max` 和 `off`。也可直接输入 `/effort max` 或 `/effort off`。`off` 关闭思考。 |
| `/context` | 空闲时查看预计剩余 token。界面会标明用量来自 API 还是本地估算。 |
| `/cancel` | 取消当前任务，或取消菜单选择。运行时也可按 `Ctrl+C` 取消任务，工具会收尾并保存会话，已写入的文件改动保留。 |
| `/exit` | 退出 FishCode。若任务仍在运行，会先取消并保存。 |

模型和推理强度设置从下一次任务开始生效，作用于当前进程。

要直接打开会话并执行单条任务，可运行 `FishCode --session "<会话 ID>" --prompt "检查测试状态"`。省略 `--session` 时，单条任务会新建会话。

## 工作原理

FishCode 启动时会读取工作区根目录的 `AGENTS.md`（如果存在）。模型每一轮可以给出答复，也可以请求工具。FishCode 校验工具参数，执行 `read`、`write`、`edit` 或 `bash`，再把结果交回模型。一个编码任务可以经过多轮读文件、改代码和跑测试。

```mermaid
flowchart TD
    A[用户提交任务] --> B[请求 DeepSeek]
    B --> C{模型返回什么}
    C -->|工具调用| D[校验参数并执行工具]
    D --> E[记录工具结果]
    E --> B
    C -->|最终答复| F[保存任务结果并返回终端]
```

| 从哪个问题开始读 | 源码入口 |
| --- | --- |
| 终端输入怎样进入任务循环？ | [CLI 入口](./src/cli/main.ts) · [任务循环](./src/agent/agent-loop.ts) |
| 任务运行时，新输入的要求放在哪里？ | [补充指令队列](./src/agent/steer-inbox.ts) |
| 对话接近上下文上限时，哪些消息会被压缩？ | [上下文管理](./src/context/manager.ts) · [摘要生成](./src/context/compactor.ts) |
| 进程退出后，怎样找回历史和未完成的任务？ | [会话日志](./src/session/jsonl-store.ts) · [会话恢复](./src/session/recovery.ts) · [CLI 恢复用例](./test/cli/cli.test.ts) |

## 配置与开发

默认状态目录在用户主目录下的 `.fishcode/`，可通过环境变量 `FISHCODE_HOME` 指定。首次交互配置的 Key 以明文保存在状态目录的 `.env` 中，也可通过环境变量 `DEEPSEEK_API_KEY` 提供。会话以 JSONL 保存在 `sessions/` 下，一个会话由一个进程写入。默认模型为 `deepseek-flash`，可通过 `DEEPSEEK_MODEL` 调整。其他配置见 [.env.example](./.env.example)。

安装依赖后，下面两条命令分别运行格式与类型检查、运行固定模型回复驱动的编码集成测试。测试会在临时工作区读写文件、执行 Bash 命令，并验证修改结果，可以离线运行。

```sh
npm run check
node node_modules/vitest/dist/cli.js --run test/integration/coding-loop.test.ts
```

FishCode 自行实现任务循环、工具调度和会话管理，架构设计参考了 [Pi](https://github.com/earendil-works/pi)。

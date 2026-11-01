## 分支命名规则

- 创建 Git 分支时，不得使用 `codex/` 前缀。
- 一个模块只创建一个分支；同一模块的所有子任务复用该分支，不为子任务单独创建分支。

## 代码注释

- 代码注释一律使用中文

## TypeScript 约定

- 相对导入保留 `.ts` 扩展名（`tsconfig.json` 中 `allowImportingTsExtensions`）。
- 只使用可擦除的 TypeScript 语法：不使用 `enum`、`namespace`、参数属性和动态 `import()`（`erasableSyntaxOnly`）。
- 不使用 `any`（Biome 中为错误级别）。外部数据先作为 `unknown` 接收，校验后再使用。

## 依赖管理

- 直接依赖使用精确版本号。
- 依赖变更时同步更新 `package-lock.json`；安装使用 `npm install --ignore-scripts`，干净安装使用 `npm ci --ignore-scripts`，不执行依赖的生命周期脚本。


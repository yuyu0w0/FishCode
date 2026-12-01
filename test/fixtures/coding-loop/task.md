# 修复 sumPrices

`src/sum-prices.mjs` 中的 `sumPrices` 跳过了数组的第一项。修复该函数，满足以下要求。

- `sumPrices([2, 3])` 返回 `5`。
- `sumPrices([])` 返回 `0`。
- 调用后原数组内容保持不变。

保留已有测试，在 `test/sum-prices.regression.test.mjs` 增加一条验证原数组内容的回归测试，并运行 `node --test`。

import assert from "node:assert/strict";
import test from "node:test";
import { sumPrices } from "../src/sum-prices.mjs";

test("计入第一项价格", () => {
	assert.equal(sumPrices([2, 3]), 5);
});

test("空数组返回零", () => {
	assert.equal(sumPrices([]), 0);
});

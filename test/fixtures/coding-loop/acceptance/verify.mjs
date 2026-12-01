import assert from "node:assert/strict";
import test from "node:test";
import { sumPrices } from "../workspace/src/sum-prices.mjs";

test("计入首项并保留负数及小数", () => {
	assert.equal(sumPrices([2, 3]), 5);
	assert.equal(sumPrices([-1, 2.5, 3]), 4.5);
});

test("空数组返回零", () => {
	assert.equal(sumPrices([]), 0);
});

test("原数组保持原样", () => {
	const prices = Object.freeze([2, 3]);
	assert.equal(sumPrices(prices), 5);
	assert.deepEqual(prices, [2, 3]);
});

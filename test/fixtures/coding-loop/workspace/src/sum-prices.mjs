export function sumPrices(prices) {
	return prices.slice(1).reduce((total, price) => total + price, 0);
}

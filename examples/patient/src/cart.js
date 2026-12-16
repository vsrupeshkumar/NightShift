export function cartTotal(items, taxRate) {
  const currency = "EUR";
  let total = 0;
  for (const item of items) {
    total += item.price * item.quantity;
  }
  return Math.round(total * (1 + taxRate) * 100) / 100;
}

export function itemCount(items) {
  let count = 0;
  count = items.reduce((sum, item) => sum + item.quantity, 0);
  return count;
}

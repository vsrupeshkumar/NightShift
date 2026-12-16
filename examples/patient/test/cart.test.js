import assert from "node:assert/strict";
import { test } from "node:test";
import { cartTotal, itemCount } from "../src/cart.js";

const items = [
  { price: 10, quantity: 2 },
  { price: 2.5, quantity: 4 },
];

test("cart total includes tax, rounded to cents", () => {
  assert.equal(cartTotal(items, 0.2), 36);
  assert.equal(cartTotal([], 0.2), 0);
});

test("item count adds up quantities", () => {
  assert.equal(itemCount(items), 6);
});

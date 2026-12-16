import assert from "node:assert/strict";
import { test } from "node:test";
import { discountRate, isEligibleForDiscount } from "../src/discounts.js";

test("loyal customers get a discount", () => {
  assert.equal(isEligibleForDiscount({ orders: 5, blocked: false }), true);
  assert.equal(discountRate({ orders: 9, blocked: false }), 0.1);
});

test("new and blocked customers do not", () => {
  assert.equal(isEligibleForDiscount({ orders: 4, blocked: false }), false);
  assert.equal(isEligibleForDiscount({ orders: 50, blocked: true }), false);
});

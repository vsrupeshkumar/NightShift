import assert from "node:assert/strict";
import { test } from "node:test";
import { shippingCost } from "../src/shipping.js";

test("shipping cost by weight and speed", () => {
  assert.equal(shippingCost(2, false), 5);
  assert.equal(shippingCost(12, false), 12);
  assert.equal(shippingCost(2, true), 15);
  assert.equal(shippingCost(12, true), 25);
});

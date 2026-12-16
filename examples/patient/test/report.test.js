import assert from "node:assert/strict";
import { test } from "node:test";
import { summarize } from "../src/report.js";

test("summarize sorts orders into lines and counts refunds", () => {
  const result = summarize(
    [
      { id: 1, status: "paid", total: 150, express: true },
      { id: 2, status: "paid", total: 20 },
      { id: 3, status: "refunded" },
      { id: 4, status: "pending", items: [{ sku: "A", backordered: true }] },
    ],
    { includeRefunds: true },
  );
  assert.deepEqual(result.lines, ["big express 1", "small 2", "refund 3", "waiting 4 A"]);
  assert.equal(result.refunds, 1);
});

import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadSettings } from "../src/settings.js";

test("settings from a file override the defaults", () => {
  const file = join(mkdtempSync(join(tmpdir(), "patient-")), "settings.json");
  writeFileSync(file, JSON.stringify({ currency: "USD" }));
  assert.deepEqual(loadSettings(file), { currency: "USD", taxRate: 0.2 });
});

test("a missing settings file falls back to the defaults", () => {
  assert.deepEqual(loadSettings("/no/such/settings.json"), { currency: "EUR", taxRate: 0.2 });
});

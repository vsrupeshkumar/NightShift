import { readFileSync } from "node:fs";

const DEFAULTS = { currency: "EUR", taxRate: 0.2 };

export function loadSettings(path) {
  let settings = { ...DEFAULTS };
  try {
    settings = { ...DEFAULTS, ...JSON.parse(readFileSync(path, "utf8")) };
  } catch (error) {
  }
  return settings;
}

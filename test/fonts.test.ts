import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { FACES, FONT_DIR, fontFaces, loadFonts } from "../src/fonts.ts";
import { tempDir } from "./helpers.ts";

test("the look's fonts are in the repository, each beside its license", () => {
  const fonts = loadFonts();
  assert.deepEqual([...fonts.keys()], FACES.map((face) => face.file));
  for (const [file, data] of fonts) assert.equal(data.subarray(0, 4).toString("latin1"), "wOF2", `${file} is a WOFF2 font`);
  for (const license of ["OFL-EB-Garamond.txt", "OFL-Figtree.txt", "OFL-Geist-Mono.txt"]) {
    assert.match(readFileSync(join(FONT_DIR, license), "utf8"), /SIL OPEN FONT LICENSE Version 1\.1/, license);
  }
});

test("a served face points at the control room; an inline face carries the font itself", () => {
  const fonts = new Map([["figtree.woff2", Buffer.from("wOF2 figtree")]]);
  const face = '@font-face{font-family:"Figtree";font-style:normal;font-weight:300 900;font-display:swap;src:url(';
  assert.equal(fontFaces("served", fonts), `${face}/fonts/figtree.woff2) format("woff2")}`);
  assert.equal(fontFaces("inline", fonts), `${face}data:font/woff2;base64,${Buffer.from("wOF2 figtree").toString("base64")}) format("woff2")}`);
});

test("a missing font is left out, and the pages fall back to the system's fonts", () => {
  const dir = tempDir("nightshift-fonts-");
  writeFileSync(join(dir, "geist-mono.woff2"), "wOF2");
  const fonts = loadFonts(dir);
  assert.deepEqual([...fonts.keys()], ["geist-mono.woff2"]);
  assert.match(fontFaces("served", fonts), /^@font-face\{font-family:"Geist Mono";[^}]*\}$/);
  assert.equal(fontFaces("served", new Map()), "");
});

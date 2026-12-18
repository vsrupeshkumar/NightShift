/**
 * The three typefaces of Night Shift's look, kept in the repository so the control room and the morning report need
 * no network: EB Garamond for what you read first, Figtree for everything else, Geist Mono for ids and the night log.
 * All three are under the SIL Open Font License; the license files sit beside the fonts in src/control-room/fonts.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const FONT_DIR = join(dirname(fileURLToPath(import.meta.url)), "control-room", "fonts");

interface Face {
  readonly family: string;
  readonly file: string;
  readonly style: "normal" | "italic";
  /** The weights the variable font covers. */
  readonly weight: string;
}

export const FACES: readonly Face[] = [
  { family: "EB Garamond", file: "eb-garamond.woff2", style: "normal", weight: "400 800" },
  { family: "EB Garamond", file: "eb-garamond-italic.woff2", style: "italic", weight: "400 800" },
  { family: "Figtree", file: "figtree.woff2", style: "normal", weight: "300 900" },
  { family: "Geist Mono", file: "geist-mono.woff2", style: "normal", weight: "100 900" },
];

/** The fonts that are on this machine, by file name. A missing one is left out: the pages fall back to system fonts. */
export function loadFonts(dir = FONT_DIR): ReadonlyMap<string, Buffer> {
  const fonts = new Map<string, Buffer>();
  for (const face of FACES) {
    const path = join(dir, face.file);
    if (existsSync(path)) fonts.set(face.file, readFileSync(path));
  }
  return fonts;
}

/**
 * The @font-face rules for the fonts that are there. "served" points at the control room's /fonts/ route; "inline"
 * puts each font inside the rule as data, for the morning report, which must stand alone as one file.
 */
export function fontFaces(source: "served" | "inline", fonts: ReadonlyMap<string, Buffer> = loadFonts()): string {
  return FACES.filter((face) => fonts.has(face.file))
    .map((face) => {
      const url = source === "served" ? `/fonts/${face.file}` : `data:font/woff2;base64,${fonts.get(face.file)?.toString("base64")}`;
      return `@font-face{font-family:"${face.family}";font-style:${face.style};font-weight:${face.weight};font-display:swap;src:url(${url}) format("woff2")}`;
    })
    .join("\n");
}

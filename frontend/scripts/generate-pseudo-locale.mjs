#!/usr/bin/env node
/**
 * Generates `src/i18n/messages/en-XA.json` (pseudo-locale) from `en.json`
 * for development and visual/UI testing only (#1964).
 *
 * Refuses to generate in production builds (`NODE_ENV=production`) unless
 * `NEXT_PUBLIC_ENABLE_PSEUDO_LOCALE=1` is explicitly set.
 */
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const messagesDir = resolve(scriptDir, "..", "src", "i18n", "messages");

const ACCENT_MAP = {
  a: "á", b: "ƀ", c: "ç", d: "đ", e: "é", f: "ƒ", g: "ğ", h: "ħ", i: "î",
  j: "ĵ", k: "ķ", l: "ł", m: "ɱ", n: "ñ", o: "ø", p: "þ", q: "ǫ", r: "ŕ",
  s: "š", t: "ŧ", u: "ü", v: "ṽ", w: "ŵ", x: "ẋ", y: "ÿ", z: "ž",
  A: "Å", B: "Ɓ", C: "Ç", D: "Đ", E: "É", F: "Ƒ", G: "Ğ", H: "Ħ", I: "Î",
  J: "Ĵ", K: "Ķ", L: "Ł", M: "Ṁ", N: "Ñ", O: "Ø", P: "Þ", Q: "Ǫ", R: "Ŕ",
  S: "Š", T: "Ŧ", U: "Ü", V: "Ṽ", W: "Ŵ", X: "Ẋ", Y: "Ÿ", Z: "Ž",
};
const PADDING_POOL = "áéîøüñçšž";

function accentText(text) {
  let out = "";
  for (let i = 0; i < text.length; i += 1) {
    out += ACCENT_MAP[text[i]] ?? text[i];
  }
  return out;
}

function findClose(src, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < src.length; i += 1) {
    if (src[i] === "{") depth += 1;
    else if (src[i] === "}") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function pseudoLocalize(input) {
  if (!input) return input;
  let transformed = "";
  let i = 0;
  while (i < input.length) {
    if (input[i] === "{") {
      const close = findClose(input, i);
      if (close === -1) {
        transformed += input.slice(i);
        break;
      }
      transformed += input.slice(i, close + 1);
      i = close + 1;
    } else if (input[i] === "<") {
      const close = input.indexOf(">", i + 1);
      if (close === -1) {
        transformed += accentText(input.slice(i));
        break;
      }
      transformed += input.slice(i, close + 1);
      i = close + 1;
    } else {
      let next = input.length;
      const b = input.indexOf("{", i);
      const t = input.indexOf("<", i);
      if (b !== -1 && b < next) next = b;
      if (t !== -1 && t < next) next = t;
      transformed += accentText(input.slice(i, next));
      i = next;
    }
  }
  const stripped = input.replace(/\{[^}]*\}/g, "").replace(/<[^>]*>/g, "").trim();
  const expandChars = Math.max(2, Math.ceil(stripped.length * 0.4));
  let pad = "";
  for (let p = 0; p < expandChars; p += 1) pad += PADDING_POOL[p % PADDING_POOL.length];
  return `[${transformed} ~${pad}]`;
}

function walkCatalog(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === "string") out[k] = pseudoLocalize(v);
    else if (v && typeof v === "object" && !Array.isArray(v)) out[k] = walkCatalog(v);
    else out[k] = v;
  }
  return out;
}

async function main() {
  const isProd = process.env.NODE_ENV === "production";
  const optIn = process.env.NEXT_PUBLIC_ENABLE_PSEUDO_LOCALE === "1";
  if (isProd && !optIn) {
    console.log("Skipping en-XA pseudo-locale generation in production build.");
    return;
  }
  const en = JSON.parse(await readFile(join(messagesDir, "en.json"), "utf8"));
  const pseudo = walkCatalog(en);
  const outPath = join(messagesDir, "en-XA.json");
  await writeFile(outPath, JSON.stringify(pseudo, null, 2) + "\n", "utf8");
  console.log(`Generated pseudo-locale catalog at ${outPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

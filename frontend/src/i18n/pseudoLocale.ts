/**
 * Pseudo-locale (`en-XA`) generator for UI overflow & hardcoded-string testing (#1964).
 *
 * - Transforms visible ASCII text into accented lookalikes so hardcoded English
 *   strings stand out immediately.
 * - Expands visible text length by ~40% to surface layout clipping and wrapping bugs.
 * - Preserves ICU placeholders (`{name}`, `{count, plural, ...}`) and HTML tags intact.
 * - Enabled in development and test environments only (never shipped in production).
 */

export const PSEUDO_LOCALE = "en-XA" as const;

const ACCENT_MAP: Record<string, string> = {
  a: "á",
  b: "ƀ",
  c: "ç",
  d: "đ",
  e: "é",
  f: "ƒ",
  g: "ğ",
  h: "ħ",
  i: "î",
  j: "ĵ",
  k: "ķ",
  l: "ł",
  m: "ɱ",
  n: "ñ",
  o: "ø",
  p: "þ",
  q: "ǫ",
  r: "ŕ",
  s: "š",
  t: "ŧ",
  u: "ü",
  v: "ṽ",
  w: "ŵ",
  x: "ẋ",
  y: "ÿ",
  z: "ž",
  A: "Å",
  B: "Ɓ",
  C: "Ç",
  D: "Đ",
  E: "É",
  F: "Ƒ",
  G: "Ğ",
  H: "Ħ",
  I: "Î",
  J: "Ĵ",
  K: "Ķ",
  L: "Ł",
  M: "Ṁ",
  N: "Ñ",
  O: "Ø",
  P: "Þ",
  Q: "Ǫ",
  R: "Ŕ",
  S: "Š",
  T: "Ŧ",
  U: "Ü",
  V: "Ṽ",
  W: "Ŵ",
  X: "Ẋ",
  Y: "Ÿ",
  Z: "Ž",
};

const PADDING_POOL = "áéîøüñçšž";

export function isPseudoLocaleEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (env.NEXT_PUBLIC_ENABLE_PSEUDO_LOCALE === "1") return true;
  if (env.NEXT_PUBLIC_ENABLE_PSEUDO_LOCALE === "0") return false;
  return env.NODE_ENV !== "production";
}

function accentPlainText(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] ?? "";
    out += ACCENT_MAP[ch] ?? ch;
  }
  return out;
}

function findClosingBrace(src: string, openIdx: number): number {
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

function pseudoTransformIcuBlock(block: string): string {
  // Simple placeholder `{name}` or `{name, number}`: preserve untouched.
  const firstComma = block.indexOf(",");
  if (firstComma === -1) return `{${block}}`;

  const rest = block.slice(firstComma + 1);
  const secondComma = rest.indexOf(",");
  const rawType = (secondComma === -1 ? rest : rest.slice(0, secondComma)).trim();
  if (rawType !== "plural" && rawType !== "select" && rawType !== "selectordinal") {
    return `{${block}}`;
  }
  if (secondComma === -1) return `{${block}}`;

  const prefix = block.slice(0, firstComma + 1 + secondComma + 1);
  const options = rest.slice(secondComma + 1);
  let result = "";
  let i = 0;
  while (i < options.length) {
    if (options[i] === "{") {
      const close = findClosingBrace(options, i);
      if (close === -1) {
        result += options.slice(i);
        break;
      }
      const branch = options.slice(i + 1, close);
      result += `{${pseudoTransformInner(branch)}}`;
      i = close + 1;
    } else {
      result += options[i];
      i += 1;
    }
  }
  return `{${prefix}${result}}`;
}

function pseudoTransformInner(src: string): string {
  let out = "";
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "{") {
      const close = findClosingBrace(src, i);
      if (close === -1) {
        out += src.slice(i);
        break;
      }
      out += pseudoTransformIcuBlock(src.slice(i + 1, close));
      i = close + 1;
    } else if (ch === "<") {
      const closeTag = src.indexOf(">", i + 1);
      if (closeTag === -1) {
        out += accentPlainText(src.slice(i));
        break;
      }
      out += src.slice(i, closeTag + 1);
      i = closeTag + 1;
    } else {
      let nextSpecial = src.length;
      const nextBrace = src.indexOf("{", i);
      const nextTag = src.indexOf("<", i);
      if (nextBrace !== -1 && nextBrace < nextSpecial) nextSpecial = nextBrace;
      if (nextTag !== -1 && nextTag < nextSpecial) nextSpecial = nextTag;
      out += accentPlainText(src.slice(i, nextSpecial));
      i = nextSpecial;
    }
  }
  return out;
}

/**
 * Pseudo-localizes a single ICU message string:
 * - Accents visible letters
 * - Preserves ICU placeholders and HTML/rich-text tags
 * - Expands visible length by ~40% with deterministic padding
 * - Wraps in `[...]` brackets to expose clipping or hardcoded text
 */
export function pseudoLocalizeString(input: string): string {
  if (!input) return input;
  const transformed = pseudoTransformInner(input);
  // Measure visible non-placeholder text length to compute ~40% expansion.
  const stripped = input
    .replace(/\{[^}]*\}/g, "")
    .replace(/<[^>]*>/g, "")
    .trim();
  const expandChars = Math.max(2, Math.ceil(stripped.length * 0.4));
  let padding = "";
  for (let i = 0; i < expandChars; i += 1) {
    padding += PADDING_POOL[i % PADDING_POOL.length];
  }
  return `[${transformed} ~${padding}]`;
}

export function generatePseudoCatalog<T extends Record<string, unknown>>(catalog: T): T {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(catalog)) {
    if (typeof value === "string") {
      out[key] = pseudoLocalizeString(value);
    } else if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      out[key] = generatePseudoCatalog(value as Record<string, unknown>);
    } else {
      out[key] = value;
    }
  }
  return out as T;
}

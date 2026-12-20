/**
 * ICU MessageFormat syntax validation, placeholder parity, and catalog
 * completeness checks (#1964).
 */

export type IcuPlaceholderKind =
  | "simple"
  | "number"
  | "date"
  | "time"
  | "plural"
  | "select"
  | "selectordinal";

export interface IcuParseResult {
  valid: boolean;
  placeholders: Record<string, IcuPlaceholderKind>;
  error?: string;
}

const VALID_ARG_TYPES = new Set<IcuPlaceholderKind>([
  "number",
  "date",
  "time",
  "plural",
  "select",
  "selectordinal",
]);

const VALID_PLURAL_KEYWORDS = new Set([
  "zero",
  "one",
  "two",
  "few",
  "many",
  "other",
]);

/**
 * Parses and validates an ICU MessageFormat string, collecting placeholder
 * names and their argument kinds.
 */
export function parseIcuMessage(message: string): IcuParseResult {
  const placeholders: Record<string, IcuPlaceholderKind> = {};
  const err = parseSegment(message, 0, message.length, placeholders, false);
  if (err) {
    return { valid: false, placeholders, error: err };
  }
  return { valid: true, placeholders };
}

function parseSegment(
  src: string,
  start: number,
  end: number,
  placeholders: Record<string, IcuPlaceholderKind>,
  inPluralOrSelect: boolean,
): string | null {
  let i = start;
  while (i < end) {
    const ch = src[i];
    if (ch === "'") {
      if (i + 1 < end && src[i + 1] === "'") {
        i += 2;
        continue;
      }
      // ICU quote escape starts only before syntax chars '{', '}', or '#' (in plural)
      const next = i + 1 < end ? src[i + 1] : "";
      if (next === "{" || next === "}" || (inPluralOrSelect && next === "#")) {
        i += 2;
        let closed = false;
        while (i < end) {
          if (src[i] === "'") {
            if (i + 1 < end && src[i + 1] === "'") {
              i += 2;
              continue;
            }
            i += 1;
            closed = true;
            break;
          }
          i += 1;
        }
        if (!closed) {
          return "Unclosed quoted escape sequence";
        }
        continue;
      }
      i += 1;
      continue;
    }

    if (ch === "}") {
      return `Unmatched closing brace at position ${i}`;
    }

    if (ch === "{") {
      const closeIdx = findMatchingBrace(src, i, end);
      if (closeIdx === -1) {
        return `Unclosed opening brace at position ${i}`;
      }
      const err = parseArgument(src.slice(i + 1, closeIdx), placeholders);
      if (err) return err;
      i = closeIdx + 1;
      continue;
    }

    i += 1;
  }
  return null;
}

function findMatchingBrace(src: string, openIdx: number, end: number): number {
  let depth = 0;
  let i = openIdx;
  while (i < end) {
    const ch = src[i];
    if (ch === "'") {
      if (i + 1 < end && src[i + 1] === "'") {
        i += 2;
        continue;
      }
      const next = i + 1 < end ? src[i + 1] : "";
      if (next === "{" || next === "}") {
        i += 2;
        while (i < end) {
          if (src[i] === "'") {
            if (i + 1 < end && src[i + 1] === "'") {
              i += 2;
              continue;
            }
            i += 1;
            break;
          }
          i += 1;
        }
        continue;
      }
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  return -1;
}

function parseArgument(
  inner: string,
  placeholders: Record<string, IcuPlaceholderKind>,
): string | null {
  const trimmed = inner.trim();
  if (!trimmed) return "Empty placeholder {}";

  const firstComma = trimmed.indexOf(",");
  if (firstComma === -1) {
    if (!/^[a-zA-Z0-9_]+$/.test(trimmed)) {
      return `Invalid placeholder identifier "${trimmed}"`;
    }
    placeholders[trimmed] = placeholders[trimmed] ?? "simple";
    return null;
  }

  const name = trimmed.slice(0, firstComma).trim();
  if (!/^[a-zA-Z0-9_]+$/.test(name)) {
    return `Invalid placeholder identifier "${name}"`;
  }

  const rest = trimmed.slice(firstComma + 1).trim();
  const secondComma = rest.indexOf(",");
  const rawType = (secondComma === -1 ? rest : rest.slice(0, secondComma)).trim();

  if (!VALID_ARG_TYPES.has(rawType as IcuPlaceholderKind)) {
    return `Unsupported ICU argument type "${rawType}" for placeholder "${name}"`;
  }
  const kind = rawType as IcuPlaceholderKind;
  placeholders[name] = kind;

  if (kind === "plural" || kind === "selectordinal" || kind === "select") {
    if (secondComma === -1) {
      return `Missing options block for ${kind} placeholder "${name}"`;
    }
    const optionsStr = rest.slice(secondComma + 1);
    return parseSelectOrPluralOptions(optionsStr, kind, name, placeholders);
  }

  return null;
}

function parseSelectOrPluralOptions(
  optionsStr: string,
  kind: "plural" | "selectordinal" | "select",
  argName: string,
  placeholders: Record<string, IcuPlaceholderKind>,
): string | null {
  let i = 0;
  const len = optionsStr.length;
  let hasOther = false;
  let optionCount = 0;

  while (i < len) {
    while (i < len && /\s/.test(optionsStr[i] ?? "")) i += 1;
    if (i >= len) break;

    // Optional `offset:N` for plural/selectordinal
    if (
      optionCount === 0 &&
      (kind === "plural" || kind === "selectordinal") &&
      optionsStr.slice(i).startsWith("offset:")
    ) {
      i += "offset:".length;
      const numMatch = optionsStr.slice(i).match(/^\s*(\d+)/);
      if (!numMatch) {
        return `Invalid plural offset in placeholder "${argName}"`;
      }
      i += numMatch[0].length;
      continue;
    }

    // Selector key (e.g. `one`, `other`, `=0`, `male`)
    const keyStart = i;
    while (i < len && !/\s|\{/.test(optionsStr[i] ?? "")) i += 1;
    const selector = optionsStr.slice(keyStart, i);
    if (!selector) {
      return `Expected option selector in ${kind} placeholder "${argName}"`;
    }

    if (kind === "plural" || kind === "selectordinal") {
      const isExact = /^=\d+$/.test(selector);
      if (!isExact && !VALID_PLURAL_KEYWORDS.has(selector)) {
        return `Invalid ${kind} selector "${selector}" in placeholder "${argName}"`;
      }
    }
    if (selector === "other") hasOther = true;

    while (i < len && /\s/.test(optionsStr[i] ?? "")) i += 1;
    if (optionsStr[i] !== "{") {
      return `Expected '{' after selector "${selector}" in placeholder "${argName}"`;
    }
    const closeIdx = findMatchingBrace(optionsStr, i, len);
    if (closeIdx === -1) {
      return `Unclosed option block for selector "${selector}" in placeholder "${argName}"`;
    }

    const branchErr = parseSegment(
      optionsStr,
      i + 1,
      closeIdx,
      placeholders,
      true,
    );
    if (branchErr) return branchErr;

    optionCount += 1;
    i = closeIdx + 1;
  }

  if (optionCount === 0) {
    return `No options found for ${kind} placeholder "${argName}"`;
  }
  if (!hasOther) {
    return `Missing required "other" branch in ${kind} placeholder "${argName}"`;
  }
  return null;
}

export function flattenMessages(
  obj: Record<string, unknown>,
  prefix = "",
  out: Record<string, unknown> = {},
): Record<string, unknown> {
  for (const [key, value] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      flattenMessages(value as Record<string, unknown>, path, out);
    } else {
      out[path] = value;
    }
  }
  return out;
}

export function matchesAllowlist(key: string, allowlist: readonly string[]): boolean {
  for (const pattern of allowlist) {
    if (pattern.endsWith(".*")) {
      const prefix = pattern.slice(0, -1); // keeps trailing dot
      if (key.startsWith(prefix)) return true;
    } else if (key === pattern) {
      return true;
    }
  }
  return false;
}

export interface CompletenessInput {
  catalogs: Record<string, Record<string, unknown>>;
  defaultLocale?: string;
  usedKeys?: ReadonlySet<string>;
  dynamicAllowlist?: readonly string[];
}

export interface CompletenessReport {
  ok: boolean;
  errors: string[];
  unusedKeys: string[];
  totalKeys: number;
}

export function validateCatalogCompleteness(input: CompletenessInput): CompletenessReport {
  const defaultLocale = input.defaultLocale ?? "en";
  const allowlist = input.dynamicAllowlist ?? [];
  const errors: string[] = [];
  const unusedKeys: string[] = [];

  const baseCatalog = input.catalogs[defaultLocale];
  if (!baseCatalog) {
    return {
      ok: false,
      errors: [`Default locale catalog "${defaultLocale}" is missing`],
      unusedKeys: [],
      totalKeys: 0,
    };
  }

  const baseFlat = flattenMessages(baseCatalog);
  const baseKeys = Object.keys(baseFlat);
  const basePlaceholders = new Map<string, Record<string, IcuPlaceholderKind>>();

  // Validate default locale leaves & ICU syntax
  for (const key of baseKeys) {
    const val = baseFlat[key];
    if (typeof val !== "string" || val.length === 0) {
      errors.push(`[${defaultLocale}] empty or non-string leaf: ${key}`);
      continue;
    }
    const parsed = parseIcuMessage(val);
    if (!parsed.valid) {
      errors.push(`[${defaultLocale}] invalid ICU syntax in "${key}": ${parsed.error}`);
    } else {
      basePlaceholders.set(key, parsed.placeholders);
    }
  }

  // Validate every other locale against default locale
  for (const [locale, catalog] of Object.entries(input.catalogs)) {
    if (locale === defaultLocale) continue;
    const flat = flattenMessages(catalog);

    for (const key of baseKeys) {
      if (!(key in flat)) {
        errors.push(`[${locale}] missing key: ${key}`);
        continue;
      }
      const val = flat[key];
      if (typeof val !== "string" || val.length === 0) {
        errors.push(`[${locale}] empty or non-string leaf: ${key}`);
        continue;
      }
      const parsed = parseIcuMessage(val);
      if (!parsed.valid) {
        errors.push(`[${locale}] invalid ICU syntax in "${key}": ${parsed.error}`);
        continue;
      }
      const expected = basePlaceholders.get(key);
      if (expected) {
        for (const [name, kind] of Object.entries(expected)) {
          if (!(name in parsed.placeholders)) {
            errors.push(`[${locale}] missing ICU placeholder "{${name}}" in "${key}"`);
          } else if (parsed.placeholders[name] !== kind) {
            errors.push(
              `[${locale}] ICU placeholder "{${name}}" type mismatch in "${key}": expected ${kind}, got ${parsed.placeholders[name]}`,
            );
          }
        }
        for (const name of Object.keys(parsed.placeholders)) {
          if (!(name in expected)) {
            errors.push(`[${locale}] unexpected ICU placeholder "{${name}}" in "${key}"`);
          }
        }
      }
    }

    for (const key of Object.keys(flat)) {
      if (!(key in baseFlat)) {
        errors.push(`[${locale}] key not present in ${defaultLocale}: ${key}`);
      }
    }
  }

  // Unused key detection when static usage analysis is provided
  if (input.usedKeys) {
    for (const key of baseKeys) {
      if (!input.usedKeys.has(key) && !matchesAllowlist(key, allowlist)) {
        unusedKeys.push(key);
        errors.push(`[${defaultLocale}] unused key (not referenced by t() and not allowlisted): ${key}`);
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    unusedKeys,
    totalKeys: baseKeys.length,
  };
}

#!/usr/bin/env node
/**
 * i18n message-catalog completeness & ICU gate (#1575, #1964).
 *
 * Fails (exit 1) when:
 *  1. any locale catalog is missing keys that `en.json` has, or has extra
 *     keys `en.json` lacks;
 *  2. a message leaf is not a non-empty string;
 *  3. any message contains invalid ICU MessageFormat syntax;
 *  4. any locale's ICU placeholders diverge from `en.json` (missing, extra, or
 *     type mismatch);
 *  5. a namespace or key referenced via useTranslations/getTranslations does
 *     not resolve in `en.json`;
 *  6. a key in `en.json` is unused across source files and not listed in
 *     `src/i18n/dynamic-keys.allowlist.json`.
 *
 * Run: node scripts/check-i18n-messages.mjs   (or `pnpm i18n:check`)
 */
import { readdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const frontendRoot = resolve(scriptDir, "..");
const messagesDir = join(frontendRoot, "src", "i18n", "messages");
const allowlistPath = join(frontendRoot, "src", "i18n", "dynamic-keys.allowlist.json");
const srcDir = join(frontendRoot, "src");
const DEFAULT_LOCALE = "en";
const IGNORED_GENERATED_LOCALES = new Set(["en-XA"]);

const VALID_ICU_TYPES = new Set([
  "number",
  "date",
  "time",
  "plural",
  "select",
  "selectordinal",
]);
const VALID_PLURAL_KEYWORDS = new Set(["zero", "one", "two", "few", "many", "other"]);

function findMatchingBrace(src, openIdx, end) {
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

function parseIcuSegment(src, start, end, placeholders, inPluralOrSelect) {
  let i = start;
  while (i < end) {
    const ch = src[i];
    if (ch === "'") {
      if (i + 1 < end && src[i + 1] === "'") {
        i += 2;
        continue;
      }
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
        if (!closed) return "Unclosed quoted escape sequence";
        continue;
      }
      i += 1;
      continue;
    }
    if (ch === "}") return `Unmatched closing brace at position ${i}`;
    if (ch === "{") {
      const closeIdx = findMatchingBrace(src, i, end);
      if (closeIdx === -1) return `Unclosed opening brace at position ${i}`;
      const err = parseIcuArgument(src.slice(i + 1, closeIdx), placeholders);
      if (err) return err;
      i = closeIdx + 1;
      continue;
    }
    i += 1;
  }
  return null;
}

function parseIcuArgument(inner, placeholders) {
  const trimmed = inner.trim();
  if (!trimmed) return "Empty placeholder {}";
  const firstComma = trimmed.indexOf(",");
  if (firstComma === -1) {
    if (!/^[a-zA-Z0-9_]+$/.test(trimmed)) return `Invalid placeholder identifier "${trimmed}"`;
    placeholders[trimmed] = placeholders[trimmed] ?? "simple";
    return null;
  }
  const name = trimmed.slice(0, firstComma).trim();
  if (!/^[a-zA-Z0-9_]+$/.test(name)) return `Invalid placeholder identifier "${name}"`;
  const rest = trimmed.slice(firstComma + 1).trim();
  const secondComma = rest.indexOf(",");
  const rawType = (secondComma === -1 ? rest : rest.slice(0, secondComma)).trim();
  if (!VALID_ICU_TYPES.has(rawType)) {
    return `Unsupported ICU argument type "${rawType}" for placeholder "${name}"`;
  }
  placeholders[name] = rawType;
  if (rawType === "plural" || rawType === "selectordinal" || rawType === "select") {
    if (secondComma === -1) return `Missing options block for ${rawType} placeholder "${name}"`;
    const optionsStr = rest.slice(secondComma + 1);
    let i = 0;
    let hasOther = false;
    let count = 0;
    while (i < optionsStr.length) {
      while (i < optionsStr.length && /\s/.test(optionsStr[i])) i += 1;
      if (i >= optionsStr.length) break;
      if (count === 0 && (rawType === "plural" || rawType === "selectordinal") && optionsStr.slice(i).startsWith("offset:")) {
        const m = optionsStr.slice(i + 7).match(/^\s*(\d+)/);
        if (!m) return `Invalid plural offset in placeholder "${name}"`;
        i += 7 + m[0].length;
        continue;
      }
      const keyStart = i;
      while (i < optionsStr.length && !/\s|\{/.test(optionsStr[i])) i += 1;
      const selector = optionsStr.slice(keyStart, i);
      if (!selector) return `Expected selector in ${rawType} placeholder "${name}"`;
      if ((rawType === "plural" || rawType === "selectordinal") && !/^=\d+$/.test(selector) && !VALID_PLURAL_KEYWORDS.has(selector)) {
        return `Invalid ${rawType} selector "${selector}" in placeholder "${name}"`;
      }
      if (selector === "other") hasOther = true;
      while (i < optionsStr.length && /\s/.test(optionsStr[i])) i += 1;
      if (optionsStr[i] !== "{") return `Expected '{' after selector "${selector}" in placeholder "${name}"`;
      const closeIdx = findMatchingBrace(optionsStr, i, optionsStr.length);
      if (closeIdx === -1) return `Unclosed option block for selector "${selector}" in placeholder "${name}"`;
      const branchErr = parseIcuSegment(optionsStr, i + 1, closeIdx, placeholders, true);
      if (branchErr) return branchErr;
      count += 1;
      i = closeIdx + 1;
    }
    if (count === 0) return `No options found for ${rawType} placeholder "${name}"`;
    if (!hasOther) return `Missing required "other" branch in ${rawType} placeholder "${name}"`;
  }
  return null;
}

function parseIcu(message) {
  const placeholders = {};
  const error = parseIcuSegment(message, 0, message.length, placeholders, false);
  return error ? { valid: false, placeholders, error } : { valid: true, placeholders };
}

function matchesAllowlist(key, allowlist) {
  for (const pattern of allowlist) {
    if (pattern.endsWith(".*")) {
      if (key.startsWith(pattern.slice(0, -1))) return true;
    } else if (key === pattern) {
      return true;
    }
  }
  return false;
}

async function loadCatalogs() {
  const files = (await readdir(messagesDir)).filter((f) => f.endsWith(".json"));
  if (files.length === 0) {
    throw new Error(`no message catalogs found in ${messagesDir}`);
  }
  const catalogs = new Map();
  for (const file of files) {
    const locale = file.replace(/\.json$/, "");
    if (IGNORED_GENERATED_LOCALES.has(locale)) continue;
    const raw = await readFile(join(messagesDir, file), "utf8");
    catalogs.set(locale, JSON.parse(raw));
  }
  if (!catalogs.has(DEFAULT_LOCALE)) {
    throw new Error(`default locale catalog ${DEFAULT_LOCALE}.json is missing`);
  }
  return catalogs;
}

async function loadAllowlist() {
  try {
    const raw = await readFile(allowlistPath, "utf8");
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed.allowlist) ? parsed.allowlist : [];
  } catch {
    return [];
  }
}

function flatten(obj, prefix = "", out = new Map()) {
  for (const [key, value] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      flatten(value, path, out);
    } else {
      out.set(path, value);
    }
  }
  return out;
}

async function* walkSourceFiles(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "__tests__" || entry.name === "__mocks__") {
        continue;
      }
      yield* walkSourceFiles(full);
    } else if (/\.(ts|tsx)$/.test(entry.name)) {
      yield full;
    }
  }
}

async function main() {
  const errors = [];
  const catalogs = await loadCatalogs();
  const allowlist = await loadAllowlist();
  const base = flatten(catalogs.get(DEFAULT_LOCALE));
  const basePlaceholders = new Map();

  // 1. Validate default locale leaves and ICU message syntax.
  for (const [path, value] of base) {
    if (typeof value !== "string" || value.length === 0) {
      errors.push(`[${DEFAULT_LOCALE}] empty or non-string leaf: ${path}`);
      continue;
    }
    const icu = parseIcu(value);
    if (!icu.valid) {
      errors.push(`[${DEFAULT_LOCALE}] invalid ICU syntax in "${path}": ${icu.error}`);
    } else {
      basePlaceholders.set(path, icu.placeholders);
    }
  }

  // 2. Parity, leaf types, ICU syntax, and placeholder parity across locales.
  for (const [locale, catalog] of catalogs) {
    if (locale === DEFAULT_LOCALE) continue;
    const flat = flatten(catalog);
    for (const path of base.keys()) {
      if (!flat.has(path)) {
        errors.push(`[${locale}] missing key: ${path}`);
        continue;
      }
      const val = flat.get(path);
      if (typeof val !== "string" || val.length === 0) {
        errors.push(`[${locale}] empty or non-string leaf: ${path}`);
        continue;
      }
      const icu = parseIcu(val);
      if (!icu.valid) {
        errors.push(`[${locale}] invalid ICU syntax in "${path}": ${icu.error}`);
        continue;
      }
      const expected = basePlaceholders.get(path);
      if (expected) {
        for (const [name, kind] of Object.entries(expected)) {
          if (!(name in icu.placeholders)) {
            errors.push(`[${locale}] missing ICU placeholder "{${name}}" in "${path}"`);
          } else if (icu.placeholders[name] !== kind) {
            errors.push(
              `[${locale}] ICU placeholder "{${name}}" type mismatch in "${path}": expected ${kind}, got ${icu.placeholders[name]}`,
            );
          }
        }
        for (const name of Object.keys(icu.placeholders)) {
          if (!(name in expected)) {
            errors.push(`[${locale}] unexpected ICU placeholder "{${name}}" in "${path}"`);
          }
        }
      }
    }
    for (const path of flat.keys()) {
      if (!base.has(path)) {
        errors.push(`[${locale}] key not present in ${DEFAULT_LOCALE}: ${path}`);
      }
    }
  }

  // 3. Static analysis of useTranslations/getTranslations & t() calls.
  const namespaces = new Set([...base.keys()].map((k) => k.split(".")[0]));
  const usedNamespaces = new Set();
  const usedKeys = new Set();
  const keyRefs = [];

  const hasNamespace = (ns) =>
    namespaces.has(ns) || [...base.keys()].some((k) => k.startsWith(`${ns}.`));

  const resolves = (key) =>
    base.has(key) || [...base.keys()].some((k) => k.endsWith(`.${key}`));

  for await (const file of walkSourceFiles(srcDir)) {
    const code = await readFile(file, "utf8");
    const bindings = new Map();

    for (const match of code.matchAll(
      /\b(?:const|let|var)\s+(\w+)\s*=\s*(?:await\s+)?(?:useTranslations|getTranslations)\s*(?:<[^>]*>)?\s*\(\s*["']([^"']+)["']/g,
    )) {
      bindings.set(match[1], match[2]);
      usedNamespaces.add(match[2]);
      if (!hasNamespace(match[2])) {
        errors.push(
          `[${DEFAULT_LOCALE}] namespace "${match[2]}" used in ${file} but not defined in ${DEFAULT_LOCALE}.json`,
        );
      }
    }

    for (const match of code.matchAll(
      /\b(\w+)(?:\.(?:raw|rich|markup|has))?\(\s*["']([a-zA-Z0-9_]+(?:\.[a-zA-Z0-9_]+)*)["']/g,
    )) {
      const [, fn, key] = match;
      const ns = bindings.get(fn);
      if (!ns) continue;
      keyRefs.push({ file, fn, key, ns });
      const qualified = key.includes(".") ? key : `${ns}.${key}`;
      if (base.has(qualified)) {
        usedKeys.add(qualified);
      } else if (base.has(key)) {
        usedKeys.add(key);
      }
    }
  }

  for (const { file, fn, key, ns } of keyRefs) {
    const qualified = key.includes(".") ? key : `${ns}.${key}`;
    if (!base.has(qualified) && !resolves(key)) {
      errors.push(
        `${fn}("${key}") in ${file} not found in ${DEFAULT_LOCALE}.json (expected "${qualified}")`,
      );
    }
  }

  // 4. Unused key detection (respecting dynamic-keys.allowlist.json).
  for (const key of base.keys()) {
    if (!usedKeys.has(key) && !matchesAllowlist(key, allowlist)) {
      errors.push(
        `[${DEFAULT_LOCALE}] unused key "${key}" (not referenced by any t() call and not in dynamic-keys.allowlist.json)`,
      );
    }
  }

  if (errors.length > 0) {
    console.error(`i18n check failed with ${errors.length} problem(s):\n`);
    for (const error of errors) console.error(`  - ${error}`);
    process.exit(1);
  }

  console.log(
    `i18n check passed: ${catalogs.size} locale(s), ${base.size} keys (${usedKeys.size} static + ${base.size - usedKeys.size} allowlisted), ICU syntax & placeholder parity verified.`,
  );
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

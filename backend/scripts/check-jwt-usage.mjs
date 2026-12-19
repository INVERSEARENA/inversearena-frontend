#!/usr/bin/env node
/**
 * Lint: direct `jsonwebtoken` usage is banned outside `src/services/tokenService.ts` (#1966).
 *
 * All JWT signing and verification must go through `signToken(purpose, ...)` and
 * `verifyToken(purpose, ...)` so purpose-scoped keys, `aud`/`typ` checks, and
 * pinned algorithms cannot drift between call sites. Test files are exempt.
 *
 *   pnpm run lint
 */
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ts = createRequire(join(ROOT, "package.json"))("typescript");

const ALLOWED = new Set(["src/services/tokenService.ts"]);
const isTest = (path) => /(^|\/)__tests__\//.test(path) || /\.test\.ts$/.test(path);
const BANNED_METHODS = new Set(["sign", "verify", "decode"]);

function* sourceFiles(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* sourceFiles(path);
    else if (/\.ts$/.test(entry.name) && !entry.name.endsWith(".d.ts")) yield path;
  }
}

/** Find direct jsonwebtoken imports or jwt.sign/verify/decode calls in one source text. */
export function findDirectJwtUsage(fileName, text) {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const hits = [];
  const report = (node, detail) => {
    const { line, character } = source.getLineAndCharacterOfPosition(node.getStart(source));
    hits.push({ line: line + 1, column: character + 1, detail });
  };

  const visit = (node) => {
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      node.moduleSpecifier.text === "jsonwebtoken"
    ) {
      report(node, 'import from "jsonwebtoken"');
    }
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "require" &&
      node.arguments.length === 1 &&
      ts.isStringLiteralLike(node.arguments[0]) &&
      node.arguments[0].text === "jsonwebtoken"
    ) {
      report(node, 'require("jsonwebtoken")');
    }
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === "jwt" &&
      BANNED_METHODS.has(node.expression.name.text)
    ) {
      report(node, `jwt.${node.expression.name.text}()`);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return hits;
}

function main() {
  const violations = [];
  for (const file of sourceFiles(join(ROOT, "src"))) {
    const path = relative(ROOT, file).split("\\").join("/");
    if (ALLOWED.has(path) || isTest(path)) continue;
    for (const hit of findDirectJwtUsage(path, readFileSync(file, "utf8"))) {
      violations.push(`${path}:${hit.line}:${hit.column} (${hit.detail})`);
    }
  }
  if (violations.length > 0) {
    console.error(
      `Direct jsonwebtoken usage found outside src/services/tokenService.ts (${violations.length}):\n` +
        violations.map((v) => `  ${v}`).join("\n") +
        "\nUse signToken(purpose, ...) and verifyToken(purpose, ...) from src/services/tokenService.ts instead.",
    );
    return 1;
  }
  console.log("jwt usage: ok");
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = main();
}

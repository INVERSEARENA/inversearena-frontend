#!/usr/bin/env node
/**
 * Lint: direct `jwt.sign` / `jwt.verify` calls are banned outside the single
 * purpose-bound helper (`src/config/tokenSigning.ts`, #1966).
 *
 * All token signing and verification must go through `signToken` /
 * `verifyToken` so every purpose has its own key, mandatory aud/typ claims,
 * and a pinned algorithm. Tests are exempt because they mint legacy/attack
 * tokens on purpose.
 *
 *   npm run lint
 */
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ts = createRequire(join(ROOT, "package.json"))("typescript");

const ALLOWED = new Set(["src/config/tokenSigning.ts"]);
const isTest = (path) => /(^|\/)__tests__\//.test(path) || /\.test\.ts$/.test(path);

function* sourceFiles(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* sourceFiles(path);
    else if (/\.ts$/.test(entry.name) && !entry.name.endsWith(".d.ts")) yield path;
  }
}

const isJwtObject = (node) => ts.isIdentifier(node) && node.text === "jwt";

function isDirectJwtCall(node) {
  return (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    isJwtObject(node.expression.expression) &&
    (node.expression.name.text === "sign" || node.expression.name.text === "verify")
  );
}

/** Every direct jwt.sign/jwt.verify call in one source text, as 1-based line/column. */
export function findDirectJwtCalls(fileName, text) {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const hits = [];
  const visit = (node) => {
    if (isDirectJwtCall(node)) {
      const { line, character } = source.getLineAndCharacterOfPosition(node.getStart(source));
      hits.push({ line: line + 1, column: character + 1 });
    }
    // Also catch destructured `const { sign } = jwt` used directly.
    if (
      ts.isVariableDeclaration(node) &&
      node.initializer &&
      isJwtObject(node.initializer) &&
      ts.isObjectBindingPattern(node.name) &&
      node.name.elements.some((element) => ["sign", "verify"].includes((element.propertyName ?? element.name).getText(source)))
    ) {
      const { line, character } = source.getLineAndCharacterOfPosition(node.getStart(source));
      hits.push({ line: line + 1, column: character + 1 });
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
    for (const hit of findDirectJwtCalls(path, readFileSync(file, "utf8"))) {
      violations.push(`${path}:${hit.line}:${hit.column}`);
    }
  }
  if (violations.length > 0) {
    console.error(
      `Direct jwt.sign/jwt.verify calls are banned outside src/config/tokenSigning.ts (${violations.length}):\n` +
        violations.map((v) => `  ${v}`).join("\n") +
        "\nUse signToken(purpose, claims, opts) / verifyToken(purpose, token) instead.",
    );
    return 1;
  }
  console.log("direct jwt calls: ok");
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = main();
}

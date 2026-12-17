#!/usr/bin/env node

import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ts = createRequire(join(ROOT, "package.json"))("typescript");

function* sourceFiles(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* sourceFiles(path);
    else if (/\.ts$/.test(entry.name) && !entry.name.endsWith(".d.ts")) yield path;
  }
}

const violations = [];
const TARGETS = new Set([
  "src/services/arenaSeriesService.ts",
  "src/services/arenaQueryService.ts",
  "src/services/weeklyDigestService.ts",
  "src/services/deadLetterService.ts",
  "src/services/aliasService.ts",
]);
for (const file of sourceFiles(join(ROOT, "src"))) {
  const path = relative(ROOT, file).split("\\").join("/");
  if (!TARGETS.has(path) || /(^|\/)__tests__\//.test(path) || /\.test\.ts$/.test(path)) continue;

  const text = readFileSync(file, "utf8");
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const visit = (node) => {
    if (ts.isAsExpression(node) && node.type.kind === ts.SyntaxKind.AnyKeyword) {
      const position = source.getLineAndCharacterOfPosition(node.getStart(source));
      violations.push(`${path}:${position.line + 1}:${position.character + 1}`);
    }
    if (ts.isTypeNode(node) && node.kind === ts.SyntaxKind.AnyKeyword) {
      const position = source.getLineAndCharacterOfPosition(node.getStart(source));
      violations.push(`${path}:${position.line + 1}:${position.character + 1}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
}

if (violations.length > 0) {
  console.error(`explicit any is forbidden in backend services:\n${violations.join("\n")}`);
  process.exit(1);
}

console.log("explicit any: ok");

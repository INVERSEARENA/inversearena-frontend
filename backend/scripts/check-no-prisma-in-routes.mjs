#!/usr/bin/env node
/**
 * Lint: route modules may not import the Prisma client (#1976).
 *
 * Routes parse input, call a service and serialize output; every query lives
 * in a service or repository. A route that needs a Prisma-backed service gets
 * it through `services/boundServices`, so `db/prisma` is only imported by the
 * service layer and the composition root. Equivalent to ESLint
 * `no-restricted-imports` for `db/prisma` under `src/routes`, but built on the
 * TypeScript parser like `check-env-access.mjs` (the backend has no ESLint),
 * so it also catches `require()` and dynamic `import()`. Test files are exempt.
 *
 *   npm run lint
 */
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ts = createRequire(join(ROOT, "package.json"))("typescript");

const isTest = (path) => /(^|\/)__tests__\//.test(path) || /\.test\.ts$/.test(path);
const isPrismaModule = (specifier) => /(^|\/)db\/prisma(\.[jt]s)?$/.test(specifier);

function* sourceFiles(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* sourceFiles(path);
    else if (/\.ts$/.test(entry.name) && !entry.name.endsWith(".d.ts")) yield path;
  }
}

/** Every import, `require()` and `import()` of the Prisma client in one source text, 1-based. */
export function findPrismaImports(fileName, text) {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const hits = [];
  const report = (node) => {
    const { line, character } = source.getLineAndCharacterOfPosition(node.getStart(source));
    hits.push({ line: line + 1, column: character + 1 });
  };
  const visit = (node) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteralLike(node.moduleSpecifier) &&
      isPrismaModule(node.moduleSpecifier.text)
    ) {
      report(node);
    }
    if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require")) &&
      node.arguments[0] &&
      ts.isStringLiteralLike(node.arguments[0]) &&
      isPrismaModule(node.arguments[0].text)
    ) {
      report(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return hits;
}

function main() {
  const violations = [];
  for (const file of sourceFiles(join(ROOT, "src", "routes"))) {
    const path = relative(ROOT, file).split("\\").join("/");
    if (isTest(path)) continue;
    for (const hit of findPrismaImports(path, readFileSync(file, "utf8"))) violations.push(`${path}:${hit.line}:${hit.column}`);
  }
  if (violations.length > 0) {
    console.error(
      `Route modules import the Prisma client (${violations.length}):\n` +
        violations.map((v) => `  ${v}`).join("\n") +
        "\nMove the query into a service and build the service with `withPrisma` from services/boundServices.",
    );
    return 1;
  }
  console.log("route prisma imports: ok");
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = main();
}

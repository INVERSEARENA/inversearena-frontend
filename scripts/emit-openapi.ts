#!/usr/bin/env tsx
/**
 * Emit the backend OpenAPI document deterministically (#1980).
 *
 *   pnpm --filter inversearena-scripts exec tsx emit-openapi.ts --out openapi.json
 *   pnpm --filter inversearena-scripts exec tsx emit-openapi.ts --root /tmp/base --out base.json
 *
 * Keys are sorted recursively before writing, so two runs over the same code
 * produce byte-identical artifacts. No env is required beyond backend test
 * defaults: spec generation is pure route/schema metadata.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    const sorted: Record<string, unknown> = {};
    for (const [key, entry] of entries) sorted[key] = sortKeys(entry);
    return sorted;
  }
  return value;
}

function argValue(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index === -1) return undefined;
  return args[index + 1];
}

async function main(argv: string[]): Promise<number> {
  const root = resolve(argValue(argv, "--root") ?? "..");
  const out = resolve(argValue(argv, "--out") ?? "openapi.json");
  const modulePath = resolve(root, "backend/src/openapi/registerPaths.ts");
  const mod = (await import(pathToFileURL(modulePath).href)) as {
    generateOpenApiDocument: () => unknown;
  };
  const document = sortKeys(mod.generateOpenApiDocument());
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${JSON.stringify(document, null, 2)}\n`, "utf8");
  console.log(`Wrote deterministic OpenAPI spec to ${out}`);
  return 0;
}

main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });

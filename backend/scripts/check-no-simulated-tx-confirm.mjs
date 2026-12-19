#!/usr/bin/env node

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const TARGET_FILES = [
  "src/services/transactionStateMachine.ts",
  "src/workers/txReconciler.ts",
];

const violations = [];
for (const relPath of TARGET_FILES) {
  const fullPath = join(ROOT, relPath);
  const lines = readFileSync(fullPath, "utf8").split(/\r?\n/);
  lines.forEach((line, idx) => {
    if (/\bMath\.random\s*\(/.test(line)) {
      violations.push(`${relPath}:${idx + 1}: ${line.trim()}`);
    }
  });
}

if (violations.length > 0) {
  console.error(
    `Simulated randomness (Math.random) is forbidden in transaction confirmation paths (#1968):\n${violations.join("\n")}`,
  );
  process.exit(1);
}

console.log("no simulated tx confirmation: ok");

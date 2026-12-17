import fs from "node:fs";
import path from "node:path";

const roots = ["src"];
let failed = false;

function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(file);
    else if (/\\.(ts|tsx|js|mjs)$/.test(entry.name) && !/(__tests__|\\.test\\.|\\.unit\\.)/.test(file)) {
      const text = fs.readFileSync(file, "utf8");
      if (/console\\.(log|info|warn|error|debug|table)/.test(text)) {
        console.error(`console usage is forbidden: ${file}`);
        failed = true;
      }
    }
  }
}

for (const root of roots) walk(root);
if (failed) process.exit(1);

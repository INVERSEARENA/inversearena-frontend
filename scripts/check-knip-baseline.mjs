import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";

const baselinePath = resolve("knip-baseline.json");
const update = process.argv.includes("--update");

const knip = spawnSync("npm", ["run", "knip", "--"], {
  cwd: resolve("."),
  encoding: "utf8",
  env: process.env,
});

const output = `${knip.stdout ?? ""}\n${knip.stderr ?? ""}`;
const jsonStart = output.indexOf("{");
if (jsonStart === -1) {
  console.error(output.trim() || "Knip did not return JSON.");
  process.exit(1);
}

let report;
try {
  report = JSON.parse(output.slice(jsonStart));
} catch (error) {
  console.error(output.trim() || String(error));
  process.exit(1);
}

function canonicalize(value) {
  if (Array.isArray(value)) {
    return value
      .map(canonicalize)
      .filter((item) => item !== undefined)
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  }
  if (value && typeof value === "object") {
    const normalized = {};
    for (const key of Object.keys(value).sort()) {
      if (["line", "col", "pos", "isRoot"].includes(key)) continue;
      normalized[key] = canonicalize(value[key]);
    }
    return normalized;
  }
  return value;
}

const findings = canonicalize(report);
const serialized = `${JSON.stringify(findings, null, 2)}\n`;

if (update) {
  writeFileSync(baselinePath, serialized);
  console.log(`Updated ${baselinePath}`);
  process.exit(0);
}

if (!existsSync(baselinePath)) {
  console.error("Missing knip-baseline.json. Run npm run knip:baseline.");
  process.exit(1);
}

const baseline = canonicalize(JSON.parse(readFileSync(baselinePath, "utf8")));
const baselineJson = JSON.stringify(baseline);
const currentJson = JSON.stringify(findings);

if (baselineJson === currentJson) {
  console.log("Knip findings match the committed baseline.");
  process.exit(0);
}

const baselineSet = new Set(flatFindings(baseline));
const currentSet = new Set(flatFindings(findings));
const newFindings = [...currentSet].filter((finding) => !baselineSet.has(finding)).sort();
const removedFindings = [...baselineSet].filter((finding) => !currentSet.has(finding)).sort();

console.error(`Knip found ${newFindings.length} new finding(s).`);
const lines = ["## Knip unused-code report", "", `New findings: ${newFindings.length}`];
if (newFindings.length) {
  lines.push("", "```text", ...newFindings, "```");
}
if (removedFindings.length) {
  lines.push("", `Baseline findings removed: ${removedFindings.length}`);
}

mkdirSync(resolve(".github"), { recursive: true });
writeFileSync(resolve(".github/knip-summary.md"), `${lines.join("\n")}\n`);
console.error(lines.join("\n"));
process.exit(1);

function flatFindings(value) {
  const flattened = [];
  visit(value, "");
  return flattened;

  function visit(node, prefix) {
    if (Array.isArray(node)) {
      for (const item of node) visit(item, prefix);
      return;
    }
    if (node && typeof node === "object") {
      if (typeof node.file === "string") {
        const symbols = Array.isArray(node.symbols)
          ? node.symbols.map((symbol) => symbol.name).join(",")
          : "";
        flattened.push([node.file, node.issue, node.name, symbols].filter(Boolean).join(" | "));
      }
      for (const [key, item] of Object.entries(node)) visit(item, `${prefix}${key}.`);
      return;
    }
  }
}

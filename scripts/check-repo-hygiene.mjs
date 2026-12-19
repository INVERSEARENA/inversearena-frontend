import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(import.meta.url);
const scriptDir = dirname(scriptPath);
const repoRoot = resolve(scriptDir, "..");
const defaultAllowlistPath = resolve(scriptDir, "repo-hygiene-allowlist.json");

export const FORBIDDEN_BUILD_DIRS = ["target", ".next", "dist"];

export function normalizeTrackedPath(filePath) {
  return filePath.replace(/\\/g, "/").replace(/^\.\//, "");
}

export function checkRepoHygiene({ trackedFiles, allowedRootEntries }) {
  const errors = [];
  const allowed = new Set(allowedRootEntries);
  const rootEntries = new Set();

  for (const rawPath of trackedFiles) {
    const filePath = normalizeTrackedPath(rawPath);
    if (!filePath) continue;

    const segments = filePath.split("/");
    rootEntries.add(segments[0]);

    for (let index = 0; index < segments.length - 1; index += 1) {
      if (FORBIDDEN_BUILD_DIRS.includes(segments[index])) {
        errors.push(`Committed build output is not allowed: ${filePath}`);
        break;
      }
    }
  }

  for (const entry of [...rootEntries].sort()) {
    if (!allowed.has(entry)) {
      errors.push(`Root entry is not in the allowlist: ${entry}`);
    }
  }

  return errors;
}

export function loadAllowlist(filePath = defaultAllowlistPath) {
  const parsed = JSON.parse(readFileSync(filePath, "utf8"));
  if (!Array.isArray(parsed.rootEntries)) {
    throw new Error("repo-hygiene-allowlist.json must contain a rootEntries array");
  }
  return parsed.rootEntries;
}

export function listTrackedFiles(cwd = repoRoot) {
  const output = execFileSync("git", ["ls-files", "-z"], {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return output.split("\0").filter(Boolean);
}

if (process.argv[1] && resolve(process.argv[1]) === scriptPath) {
  const allowed = loadAllowlist();
  const tracked = listTrackedFiles();
  const errors = checkRepoHygiene({ trackedFiles: tracked, allowedRootEntries: allowed });

  if (errors.length > 0) {
    console.error(`Repository hygiene check failed with ${errors.length} problem(s):`);
    for (const error of errors) console.error(`  - ${error}`);
    process.exitCode = 1;
  } else {
    console.log(
      `Repository hygiene check passed (${tracked.length} tracked files, ${allowed.length} allowed root entries).`,
    );
  }
}

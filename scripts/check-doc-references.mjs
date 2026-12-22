#!/usr/bin/env node
/**
 * Documentation reference checker (#1960).
 *
 * Per PR:  relative links and anchors (delegated to the docs portal's
 *          check-links), backticked repository paths, contract symbols named in
 *          contract Markdown, and ADR status lines.
 * Weekly:  `--external` requests every http(s) link instead.
 *
 * Intentional exceptions live in docs-portal/link-allowlist.json as
 * { source, target, reason }; `source` may be "*".
 *
 * The repository is indexed once, so each reference is an O(1) set lookup:
 * O(total path segments + source bytes + documentation bytes) overall.
 */

import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  checkMarkdownLinks,
  collectLinkSources,
  collectMarkdownLinks,
  loadAllowlist,
} from "../docs-portal/scripts/check-links.mjs";
import { stripIgnoredSections } from "../docs-portal/scripts/markdown.mjs";

const scriptPath = fileURLToPath(import.meta.url);
const repoRoot = resolve(dirname(scriptPath), "..");

const SOURCE_EXTENSIONS = "ts|tsx|js|jsx|mjs|cjs|rs|sh|prisma|sql|md|json|yml|yaml|toml|css";
/** `dir/file.ext` or `dir/`, optionally followed by `:line` or `:from-to`. */
const PATH_PATTERN = new RegExp(
  `^(?:\\.{1,2}/)*(?:[\\w.@()\\[\\]-]+/)*[\\w.@()\\[\\]-]+(?:\\.(?:${SOURCE_EXTENSIONS})|/)(?::\\d+(?:-\\d+)?)?$`,
);
/** `call()`, `call(args)`, `snake_case` or `Type::member`. */
const SYMBOL_PATTERN = /^(?:[A-Za-z_]\w*::)*([A-Za-z_]\w*)(\(.*\))?$/;
/** Build outputs, `NNNN`/`YYYY` placeholders and the `@/` alias are not repository paths. */
const GENERATED_PATH = /(^|\/)(target|dist|mutants\.out|node_modules)(\/|$)|NNNN|YYYY|^@\//;
const ADR_PATTERN = /^docs\/adr\/\d{4}-[a-z0-9-]+\.md$/;
const ADR_STATUS_PATTERN = /^- Status: (Proposed|Accepted|Rejected|Deprecated|Superseded by .+)$/m;

export function listRepositoryFiles(rootDir) {
  return execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], {
    cwd: rootDir,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  })
    .split("\n")
    .filter((file) => file && existsSync(join(rootDir, file)));
}

/** Every file and directory path plus each of their suffixes, so `src/x.ts` resolves. */
export function buildPathIndex(files) {
  const index = new Set();
  for (const file of files) {
    const segments = file.split("/");
    for (let end = segments.length; end > 0; end -= 1) {
      const isDirectory = end < segments.length;
      for (let start = 0; start < end; start += 1) {
        index.add(segments.slice(start, end).join("/") + (isDirectory ? "/" : ""));
      }
    }
  }
  return index;
}

/**
 * Identifiers used in source; comments are ignored so stale names do not count.
 * `contract` holds everything under contract/; `app` holds TypeScript, which
 * contract docs cite by camelCase name (e.g. client-side error parsers).
 */
export function buildSymbolIndex(rootDir, files) {
  const index = { contract: new Set(), app: new Set() };
  for (const file of files) {
    let target = null;
    if (/^contract\/.*\.(rs|sh|mjs|json|toml)$/.test(file)) target = index.contract;
    else if (/^(backend|frontend)\/src\/.*\.tsx?$/.test(file)) target = index.app;
    if (!target) continue;
    const code = readFileSync(join(rootDir, file), "utf8").replace(/\/\*[\s\S]*?\*\/|(^|\s)\/\/.*$/gm, "$1");
    for (const [identifier] of code.matchAll(/[A-Za-z_]\w*/g)) target.add(identifier);
  }
  return index;
}

export function collectCodeSpans(markdown) {
  const source = stripIgnoredSections(markdown);
  const spans = [];
  let line = 1;
  let scanned = 0;
  for (const match of source.matchAll(/`([^`\n]+)`/g)) {
    for (; scanned < match.index; scanned += 1) if (source[scanned] === "\n") line += 1;
    spans.push({ text: match[1].trim(), line });
  }
  return spans;
}

function isMissingPath(span, sourcePath, paths) {
  if (!PATH_PATTERN.test(span) || GENERATED_PATH.test(span)) return false;
  const target = span.replace(/:\d+(?:-\d+)?$/, "");
  const fromDocument = posix.normalize(posix.join(posix.dirname(sourcePath), target));
  const fromRoot = posix.normalize(target).replace(/^(\.\.\/)+/, "");
  return !paths.has(fromDocument) && !paths.has(fromRoot);
}

function isMissingSymbol(span, symbols) {
  const match = SYMBOL_PATTERN.exec(span);
  if (!match) return false;
  const [, name, call] = match;
  const looksLikeFunction = Boolean(call) || /^[a-z][a-z0-9]*(_[a-z0-9]+)+$/.test(name);
  if (!looksLikeFunction || symbols.contract.has(name)) return false;
  return !(/^[a-z]+[A-Z]/.test(name) && symbols.app.has(name));
}

export function checkReferences({
  rootDir = repoRoot,
  files = listRepositoryFiles(rootDir),
  sources = collectLinkSources(rootDir),
  allowlist = loadAllowlist(),
} = {}) {
  const paths = buildPathIndex(files);
  const symbols = buildSymbolIndex(rootDir, files);
  const allowed = new Set(allowlist.map((entry) => `${entry.source}|${entry.target}`));
  const problems = [];

  for (const { sourcePath } of sources) {
    const markdown = readFileSync(join(rootDir, sourcePath), "utf8");
    const report = (line, message, target) => {
      if (allowed.has(`${sourcePath}|${target}`) || allowed.has(`*|${target}`)) return;
      problems.push(`${sourcePath}:${line}: ${message} \`${target}\``);
    };

    if (ADR_PATTERN.test(sourcePath) && !ADR_STATUS_PATTERN.test(markdown)) {
      problems.push(`${sourcePath}:1: ADR needs a "- Status:" line with a recognised status`);
    }

    const checkSymbols = sourcePath.startsWith("contract/");
    for (const { text, line } of collectCodeSpans(markdown)) {
      if (isMissingPath(text, sourcePath, paths)) report(line, "missing path", text);
      else if (checkSymbols && isMissingSymbol(text, symbols)) report(line, "unknown contract symbol", text);
    }
  }

  return problems;
}

async function probe(url, fetchImpl) {
  for (const method of ["HEAD", "GET"]) {
    try {
      const response = await fetchImpl(url, { method, signal: AbortSignal.timeout(15_000) });
      if (response.ok) return null;
      // Only a definitive "gone" is a failure: 403/429/5xx are usually bot walls or outages.
      if (method === "GET") return [404, 410].includes(response.status) ? `HTTP ${response.status}` : null;
    } catch (error) {
      if (method === "GET") return error.cause?.code ?? error.name;
    }
  }
  return null;
}

export async function checkExternalLinks({
  rootDir = repoRoot,
  sources = collectLinkSources(rootDir),
  allowlist = loadAllowlist(),
  fetchImpl = fetch,
  concurrency = 8,
} = {}) {
  const allowed = new Set(allowlist.map((entry) => entry.target));
  const locations = new Map();
  for (const { sourcePath } of sources) {
    for (const { href, line } of collectMarkdownLinks(readFileSync(join(rootDir, sourcePath), "utf8"))) {
      if (!/^https?:\/\//i.test(href) || allowed.has(href)) continue;
      if (/^https?:\/\/(localhost|127\.0\.0\.1|example\.(com|org))(?=[:/]|$)/i.test(href)) continue;
      if (!locations.has(href)) locations.set(href, []);
      locations.get(href).push(`${sourcePath}:${line}`);
    }
  }

  const queue = [...locations];
  const problems = [];
  const worker = async () => {
    for (let next = queue.pop(); next; next = queue.pop()) {
      const [url, seenAt] = next;
      const failure = await probe(url, fetchImpl);
      if (failure) problems.push(...seenAt.map((at) => `${at}: unreachable link ${url} (${failure})`));
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  return problems.sort();
}

function reportProblems(problems, label) {
  const summary = problems.length
    ? `${problems.length} ${label} problem(s)`
    : `No ${label} problems found`;
  if (process.env.GITHUB_STEP_SUMMARY) {
    const list = problems.map((problem) => `- ${problem}`).join("\n");
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## ${summary}\n\n${list}\n`);
  }
  if (problems.length === 0) return console.log(`${summary}.`);
  console.error(`${summary}:`);
  for (const problem of problems) console.error(`  - ${problem}`);
  console.error(`Fix the reference, or allowlist it with a reason in docs-portal/link-allowlist.json.`);
  process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === scriptPath) {
  if (process.argv.includes("--external")) {
    reportProblems(await checkExternalLinks(), "external link");
  } else {
    const sources = collectLinkSources(repoRoot);
    reportProblems(
      [...checkMarkdownLinks({ sources }), ...checkReferences({ sources })],
      "documentation reference",
    );
  }
}

#!/usr/bin/env tsx
/**
 * `pnpm doctor` — diagnose the local development environment (#1981).
 *
 * Checks reuse the real backend/frontend env schemas so they cannot drift.
 * Every check has its own timeout. `--offline` skips all network checks.
 * `--json` prints machine-readable output for CI.
 *
 *   pnpm doctor
 *   pnpm doctor --offline --json
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import net from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DOCS_URL =
  "https://github.com/INVERSEARENA/inversearena-frontend/blob/main/CONTRIBUTING.md#local-development-doctor";
const DEFAULT_TIMEOUT_MS = 5_000;

type CheckStatus = "pass" | "warn" | "fail" | "skip";

interface CheckResult {
  name: string;
  status: CheckStatus;
  message: string;
  hint?: string;
  docs?: string;
  details?: Record<string, unknown>;
}

const args = process.argv.slice(2);
const jsonMode = args.includes("--json");
const offline = args.includes("--offline");

function readEnvFile(filePath: string): Record<string, string> {
  const values: Record<string, string> = {};
  if (!existsSync(filePath)) return values;
  for (const rawLine of readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    const name = match[1]!;
    let value = match[2]!.trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    values[name] = value;
  }
  return values;
}

function mergedEnv(filePaths: string[]): Record<string, string | undefined> {
  const merged: Record<string, string | undefined> = {};
  for (const path of filePaths) Object.assign(merged, readEnvFile(path));
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && value.trim() !== "") merged[key] = value;
  }
  return merged;
}

const backendEnv = mergedEnv([join(ROOT, "backend", ".env")]);
const frontendEnv = mergedEnv([join(ROOT, "frontend", ".env.local"), join(ROOT, "frontend", ".env")]);

const DOCS_BY_CHECK: Record<string, string> = {
  toolchain: `${DOCS_URL}`,
  "env:backend": `${DOCS_URL}`,
  "env:frontend": `${DOCS_URL}`,
  databases: `${DOCS_URL}`,
  "rpc:network": `${DOCS_URL}`,
  contracts: `${DOCS_URL}`,
  migrations: `${DOCS_URL}`,
};

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => rejectPromise(new Error(`${label} timed out after ${ms}ms`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolvePromise(value);
      },
      (error) => {
        clearTimeout(timer);
        rejectPromise(error);
      },
    );
  });
}

function failMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function commandVersion(command: string, versionArgs: string[], timeoutMs = 2_500): Promise<string | null> {
  try {
    const { stdout, stderr } = await execFileAsync(command, versionArgs, {
      cwd: ROOT,
      timeout: timeoutMs,
      windowsHide: true,
    });
    return `${stdout}${stderr}`.trim();
  } catch {
    return null;
  }
}

function checkToolchain(): Promise<CheckResult> {
  const nodeExpected = readFileSync(join(ROOT, ".node-version"), "utf8").trim();
  const nodeActual = process.version.replace(/^v/, "");
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { packageManager?: string };
  const pnpmExpected = pkg.packageManager?.split("@")[1] ?? "10.11.1";
  const rustToolchain = readFileSync(join(ROOT, "rust-toolchain.toml"), "utf8");
  const rustExpected = /channel\s*=\s*"([^"]+)"/.exec(rustToolchain)?.[1] ?? "unknown";

  return (async () => {
    const pnpmActual = (await commandVersion("pnpm", ["--version"]))?.split(/\s+/)[0] ?? null;
    const rustActual = (await commandVersion("rustc", ["--version"]))?.split(/\s+/)[1] ?? null;
    const problems: string[] = [];
    const warnings: string[] = [];

    if (nodeActual === nodeExpected) {
      // exact match
    } else if (nodeActual.split(".").slice(0, 2).join(".") === nodeExpected.split(".").slice(0, 2).join(".")) {
      warnings.push(`Node ${nodeActual} (expected ${nodeExpected})`);
    } else {
      problems.push(`Node ${nodeActual} (expected ${nodeExpected})`);
    }

    if (!pnpmActual) {
      problems.push("pnpm is not installed");
    } else if (pnpmActual !== pnpmExpected) {
      warnings.push(`pnpm ${pnpmActual} (expected ${pnpmExpected})`);
    }

    if (!rustActual) {
      warnings.push(`rustc not found (expected ${rustExpected})`);
    } else if (rustActual !== rustExpected) {
      warnings.push(`rustc ${rustActual} (expected ${rustExpected})`);
    }

    if (problems.length > 0) {
      return {
        name: "toolchain",
        status: "fail",
        message: problems.join("; "),
        hint: "Use the devcontainer, or install the pinned versions from .node-version, package.json and rust-toolchain.toml.",
        docs: DOCS_BY_CHECK.toolchain,
      };
    }
    if (warnings.length > 0) {
      return {
        name: "toolchain",
        status: "warn",
        message: warnings.join("; "),
        hint: "Run `corepack enable && corepack use pnpm@10.11.1` and `rustup toolchain install 1.96.0`.",
        docs: DOCS_BY_CHECK.toolchain,
      };
    }
    return {
      name: "toolchain",
      status: "pass",
      message: `Node ${nodeActual}, pnpm ${pnpmActual}, rustc ${rustActual}`,
      docs: DOCS_BY_CHECK.toolchain,
    };
  })();
}

async function checkBackendEnv(): Promise<CheckResult> {
  const mod = (await import(pathToFileURL(join(ROOT, "backend/src/config/env.ts")).href)) as {
    ENV_VARS: Record<string, { schema: { safeParse: (v: string) => { success: boolean; error?: { issues: Array<{ message: string }> } } }; required?: boolean }>;
  };
  const issues: Array<{ name: string; message: string }> = [];
  for (const [name, spec] of Object.entries(mod.ENV_VARS)) {
    const raw = backendEnv[name];
    const value = raw === undefined || raw.trim() === "" ? undefined : raw;
    if (value === undefined) {
      if (spec.required) issues.push({ name, message: "is required but not set" });
      continue;
    }
    const parsed = spec.schema.safeParse(value);
    if (!parsed.success) {
      issues.push({
        name,
        message: parsed.error?.issues.map((issue) => issue.message).join("; ") ?? "invalid value",
      });
    }
  }
  if (issues.length > 0) {
    return {
      name: "env:backend",
      status: "fail",
      message: `${issues.length} env issue(s): ${issues.map((issue) => `${issue.name} ${issue.message}`).join("; ")}`,
      hint: "Copy backend/.env.example to backend/.env and fill the missing values (never commit real secrets).",
      docs: DOCS_BY_CHECK["env:backend"],
      details: { issues },
    };
  }
  return {
    name: "env:backend",
    status: "pass",
    message: `All ${Object.keys(mod.ENV_VARS).length} declared backend env vars are valid`,
    docs: DOCS_BY_CHECK["env:backend"],
  };
}

async function checkFrontendEnv(): Promise<CheckResult> {
  const mod = (await import(pathToFileURL(join(ROOT, "frontend/src/shared/config/env/spec.ts")).href)) as {
    CLIENT_ENV_VARS: Record<string, unknown>;
    SERVER_ENV_VARS: Record<string, unknown>;
    checkEnv: (specs: Record<string, unknown>, source: Record<string, string | undefined>) => Array<{ name: string; message: string }>;
  };
  const issues = [
    ...mod.checkEnv(mod.CLIENT_ENV_VARS, frontendEnv),
    ...mod.checkEnv(mod.SERVER_ENV_VARS, frontendEnv),
  ];
  if (issues.length > 0) {
    return {
      name: "env:frontend",
      status: "fail",
      message: `${issues.length} env issue(s): ${issues.map((issue) => `${issue.name} ${issue.message}`).join("; ")}`,
      hint: "Copy frontend/.env.example to frontend/.env.local and fill the missing values.",
      docs: DOCS_BY_CHECK["env:frontend"],
      details: { issues },
    };
  }
  return {
    name: "env:frontend",
    status: "pass",
    message: `All ${Object.keys(mod.CLIENT_ENV_VARS).length + Object.keys(mod.SERVER_ENV_VARS).length} declared frontend env vars are valid`,
    docs: DOCS_BY_CHECK["env:frontend"],
  };
}

function tcpCheck(url: string | undefined, defaultPort: number, timeoutMs = 1_500): Promise<{ ok: boolean; target: string }> {
  if (!url) return Promise.resolve({ ok: true, target: "unset" });
  let host = "localhost";
  let port = defaultPort;
  try {
    const parsed = new URL(url);
    host = parsed.hostname || "localhost";
    port = parsed.port ? Number(parsed.port) : defaultPort;
  } catch {
    return Promise.resolve({ ok: false, target: "invalid URL" });
  }
  const target = `${host}:${port}`;
  return new Promise((resolvePromise) => {
    const socket = net.createConnection({ host, port });
    const done = (ok: boolean) => {
      socket.removeAllListeners();
      socket.destroy();
      resolvePromise({ ok, target });
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

async function checkDatabases(): Promise<CheckResult> {
  if (offline) {
    return {
      name: "databases",
      status: "skip",
      message: "Offline mode: skipped Postgres, MongoDB and Redis connectivity checks",
      docs: DOCS_BY_CHECK.databases,
    };
  }
  const [postgres, mongo, redis] = await Promise.all([
    tcpCheck(backendEnv.DATABASE_URL, 5432),
    tcpCheck(backendEnv.MONGODB_URI, 27017),
    tcpCheck(backendEnv.REDIS_URL ?? "redis://localhost:6379", 6379),
  ]);
  const results = [
    { name: "Postgres", ...postgres },
    { name: "MongoDB", ...mongo },
    { name: "Redis", ...redis },
  ];
  const failed = results.filter((entry) => !entry.ok);
  if (failed.length > 0) {
    return {
      name: "databases",
      status: "fail",
      message: `Cannot reach ${failed.map((entry) => `${entry.name} (${entry.target})`).join(", ")}`,
      hint: "Start the local stack with `make dev` (or `docker compose -f docker-compose.dev.yml up -d`).",
      docs: DOCS_BY_CHECK.databases,
      details: { results },
    };
  }
  return {
    name: "databases",
    status: "pass",
    message: "Postgres, MongoDB and Redis are reachable",
    docs: DOCS_BY_CHECK.databases,
  };
}

async function rpcCall(url: string, method: string, params: unknown[], timeoutMs = 2_500): Promise<Record<string, unknown>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const body = (await response.json()) as { result?: Record<string, unknown>; error?: { message?: string } };
    if (body.error) throw new Error(body.error.message ?? "RPC error");
    if (!body.result) throw new Error("empty RPC result");
    return body.result;
  } finally {
    clearTimeout(timer);
  }
}

async function checkRpcNetwork(): Promise<CheckResult> {
  if (offline) {
    return {
      name: "rpc:network",
      status: "skip",
      message: "Offline mode: skipped Soroban RPC passphrase/ledger check",
      docs: DOCS_BY_CHECK["rpc:network"],
    };
  }
  const rpcUrl = backendEnv.SOROBAN_RPC_URL;
  const expectedPassphrase = backendEnv.STELLAR_NETWORK_PASSPHRASE;
  if (!rpcUrl) {
    return {
      name: "rpc:network",
      status: "fail",
      message: "SOROBAN_RPC_URL is not set",
      hint: "Set SOROBAN_RPC_URL in backend/.env (or run `make dev` for local quickstart).",
      docs: DOCS_BY_CHECK["rpc:network"],
    };
  }
  try {
    const [network, ledger] = await Promise.all([
      rpcCall(rpcUrl, "getNetwork", []),
      rpcCall(rpcUrl, "getLatestLedger", []),
    ]);
    const actualPassphrase =
      typeof network.passphrase === "string"
        ? network.passphrase
        : typeof network.networkPassphrase === "string"
          ? network.networkPassphrase
          : null;
    const sequence = Number(ledger.sequence ?? ledger.ledgerSequence ?? 0);
    if (expectedPassphrase && actualPassphrase && actualPassphrase !== expectedPassphrase) {
      return {
        name: "rpc:network",
        status: "fail",
        message: `RPC network passphrase mismatch: configured "${expectedPassphrase}", RPC reports "${actualPassphrase}"`,
        hint: "Point SOROBAN_RPC_URL and STELLAR_NETWORK_PASSPHRASE at the same network (testnet, mainnet or local quickstart).",
        docs: DOCS_BY_CHECK["rpc:network"],
        details: { expectedPassphrase, actualPassphrase, latestLedger: sequence },
      };
    }
    if (!Number.isFinite(sequence) || sequence <= 0) {
      return {
        name: "rpc:network",
        status: "fail",
        message: "RPC returned no latest ledger sequence",
        hint: "Check SOROBAN_RPC_URL and that the RPC service is healthy.",
        docs: DOCS_BY_CHECK["rpc:network"],
      };
    }
    return {
      name: "rpc:network",
      status: "pass",
      message: `Network passphrase matches; latest ledger ${sequence}`,
      docs: DOCS_BY_CHECK["rpc:network"],
      details: { latestLedger: sequence },
    };
  } catch (error) {
    return {
      name: "rpc:network",
      status: "fail",
      message: `Soroban RPC check failed: ${failMessage(error)}`,
      hint: "Start the local quickstart with `make dev`, or check SOROBAN_RPC_URL and network connectivity.",
      docs: DOCS_BY_CHECK["rpc:network"],
    };
  }
}

const MANIFEST_ENV_MAP: Record<string, string> = {
  arena: "ARENA_CONTRACT_ID",
  factory: "ARENA_FACTORY_CONTRACT_ID",
  payout: "PAYOUT_CONTRACT_ID",
  staking: "STAKING_CONTRACT_ID",
  fee_router: "FEE_ROUTER_CONTRACT_ID",
  reserve: "RESERVE_CONTRACT_ID",
  oracle: "ORACLE_CONTRACT_ID",
  stake_token: "STAKE_TOKEN_CONTRACT_ID",
  rwa_vault: "RWA_VAULT_CONTRACT_ID",
};

async function checkContracts(): Promise<CheckResult> {
  if (offline) {
    return {
      name: "contracts",
      status: "skip",
      message: "Offline mode: skipped on-chain WASM hash checks",
      docs: DOCS_BY_CHECK.contracts,
    };
  }
  const manifestPath = join(ROOT, "contract", "deployment-manifest.json");
  if (!existsSync(manifestPath)) {
    return {
      name: "contracts",
      status: "fail",
      message: "contract/deployment-manifest.json is missing",
      hint: "Restore the deployment manifest or deploy contracts with `make contracts-deploy`.",
      docs: DOCS_BY_CHECK.contracts,
    };
  }
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    network?: string;
    contracts?: Record<string, { id?: string; wasmHash?: string }>;
  };
  const rpcUrl = backendEnv.SOROBAN_RPC_URL;
  if (!rpcUrl) {
    return {
      name: "contracts",
      status: "fail",
      message: "SOROBAN_RPC_URL is not set, cannot resolve on-chain WASM hashes",
      hint: "Set SOROBAN_RPC_URL in backend/.env.",
      docs: DOCS_BY_CHECK.contracts,
    };
  }
  const contracts = manifest.contracts ?? {};
  const configured: Array<{ name: string; envName: string; id: string; expectedHash: string }> = [];
  for (const [name, entry] of Object.entries(contracts)) {
    const envName = MANIFEST_ENV_MAP[name];
    if (!envName) continue;
    const id = backendEnv[envName];
    if (!id || !entry?.wasmHash) continue;
    configured.push({ name, envName, id, expectedHash: entry.wasmHash });
  }
  if (configured.length === 0) {
    return {
      name: "contracts",
      status: "warn",
      message: "No manifest contract IDs are configured in backend env",
      hint: "Set ARENA_FACTORY_CONTRACT_ID, PAYOUT_CONTRACT_ID and other contract IDs from deployment-manifest.json.",
      docs: DOCS_BY_CHECK.contracts,
    };
  }
  try {
    const sdk = (await import("@stellar/stellar-sdk")) as {
      rpc: { Server: new (url: string, opts?: { allowHttp?: boolean }) => { getContractWasmByContractId: (id: string) => Promise<Buffer> } };
    };
    const server = new sdk.rpc.Server(rpcUrl, { allowHttp: rpcUrl.startsWith("http://") });
    const mismatches: string[] = [];
    const resolved: Record<string, string> = {};
    for (const contract of configured) {
      const wasm = await withTimeout(
        server.getContractWasmByContractId(contract.id),
        2_500,
        `contract ${contract.name} WASM lookup`,
      );
      const actualHash = createHash("sha256").update(wasm).digest("hex");
      resolved[contract.name] = actualHash;
      if (actualHash.toLowerCase() !== contract.expectedHash.toLowerCase()) {
        mismatches.push(
          `${contract.name} (${contract.envName}) on-chain WASM ${actualHash.slice(0, 12)}… != manifest ${contract.expectedHash.slice(0, 12)}…`,
        );
      }
    }
    if (mismatches.length > 0) {
      return {
        name: "contracts",
        status: "fail",
        message: `Contract WASM hash mismatch: ${mismatches.join("; ")}`,
        hint: "Stale contract id or manifest. Re-deploy with `make contracts-deploy` or update contract/deployment-manifest.json.",
        docs: DOCS_BY_CHECK.contracts,
        details: { resolved },
      };
    }
    return {
      name: "contracts",
      status: "pass",
      message: `${configured.length} configured contract id(s) match deployment-manifest.json WASM hashes`,
      docs: DOCS_BY_CHECK.contracts,
      details: { resolved },
    };
  } catch (error) {
    return {
      name: "contracts",
      status: "fail",
      message: `Could not resolve contract WASM hashes: ${failMessage(error)}`,
      hint: "Check SOROBAN_RPC_URL and that the configured contract ids exist on that network.",
      docs: DOCS_BY_CHECK.contracts,
    };
  }
}

async function checkMigrations(): Promise<CheckResult> {
  if (offline) {
    return {
      name: "migrations",
      status: "skip",
      message: "Offline mode: skipped Prisma migration status check",
      docs: DOCS_BY_CHECK.migrations,
    };
  }
  if (!backendEnv.DATABASE_URL) {
    return {
      name: "migrations",
      status: "fail",
      message: "DATABASE_URL is not set",
      hint: "Set DATABASE_URL in backend/.env.",
      docs: DOCS_BY_CHECK.migrations,
    };
  }
  try {
    const { stdout, stderr } = await execFileAsync(
      "pnpm",
      ["--filter", "inversearena-backend", "exec", "prisma", "migrate", "status"],
      {
        cwd: ROOT,
        env: { ...process.env, DATABASE_URL: backendEnv.DATABASE_URL },
        timeout: 5_000,
        windowsHide: true,
      },
    );
    const output = `${stdout}\n${stderr}`.trim();
    if (/up to date/i.test(output)) {
      return {
        name: "migrations",
        status: "pass",
        message: "Prisma migrations are up to date",
        docs: DOCS_BY_CHECK.migrations,
      };
    }
    return {
      name: "migrations",
      status: "fail",
      message: output.split(/\r?\n/).slice(0, 4).join(" | ") || "Prisma reports pending migrations",
      hint: "Run `make migrate` (prisma migrate deploy/dev) to apply pending migrations.",
      docs: DOCS_BY_CHECK.migrations,
    };
  } catch (error) {
    const message = failMessage(error);
    if (/not yet been applied|pending migrations|following migrations/i.test(message)) {
      return {
        name: "migrations",
        status: "fail",
        message: message.split(/\r?\n/).slice(0, 4).join(" | "),
        hint: "Run `make migrate` (prisma migrate deploy/dev) to apply pending migrations.",
        docs: DOCS_BY_CHECK.migrations,
      };
    }
    return {
      name: "migrations",
      status: "fail",
      message: `Prisma migrate status failed: ${message.split(/\r?\n/)[0]}`,
      hint: "Ensure Postgres is running (`make dev`) and DATABASE_URL is correct.",
      docs: DOCS_BY_CHECK.migrations,
    };
  }
}

async function runCheck(name: string, check: () => Promise<CheckResult>): Promise<CheckResult> {
  try {
    return await withTimeout(check(), DEFAULT_TIMEOUT_MS, name);
  } catch (error) {
    return {
      name,
      status: "fail",
      message: `${name} check failed: ${failMessage(error)}`,
      hint: "See CONTRIBUTING.md local development guide.",
      docs: DOCS_URL,
    };
  }
}

function renderHuman(results: CheckResult[]): string {
  const symbols: Record<CheckStatus, string> = {
    pass: "PASS",
    warn: "WARN",
    fail: "FAIL",
    skip: "SKIP",
  };
  const lines = ["InverseArena doctor", ""];
  for (const result of results) {
    lines.push(`[${symbols[result.status]}] ${result.name}: ${result.message}`);
    if (result.hint) lines.push(`       hint: ${result.hint}`);
    if (result.docs && result.status !== "pass") lines.push(`       docs: ${result.docs}`);
  }
  const failures = results.filter((result) => result.status === "fail").length;
  const warnings = results.filter((result) => result.status === "warn").length;
  lines.push("");
  lines.push(failures > 0 ? `Doctor found ${failures} failure(s), ${warnings} warning(s).` : `Doctor passed${warnings > 0 ? ` with ${warnings} warning(s)` : ""}.`);
  return lines.join("\n");
}

async function main(): Promise<number> {
  const results = await Promise.all([
    runCheck("toolchain", checkToolchain),
    runCheck("env:backend", checkBackendEnv),
    runCheck("env:frontend", checkFrontendEnv),
    runCheck("databases", checkDatabases),
    runCheck("rpc:network", checkRpcNetwork),
    runCheck("contracts", checkContracts),
    runCheck("migrations", checkMigrations),
  ]);
  const ok = results.every((result) => result.status !== "fail");
  if (jsonMode) {
    console.log(JSON.stringify({ ok, offline, checks: results }, null, 2));
  } else {
    console.log(renderHuman(results));
  }
  return ok ? 0 : 1;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });

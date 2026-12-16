#!/usr/bin/env node
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const args = new Set(process.argv.slice(2));
const jsonMode = args.has('--json');
const offlineMode = args.has('--offline');

const results = [];

function addResult(name, status, detail, hint) {
  results.push({ name, status, detail, hint });
}

function checkCommand(name, cmd, hint) {
  try {
    const out = execSync(cmd, { encoding: 'utf8', timeout: 4000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    addResult(name, 'pass', out.split('\n')[0], null);
  } catch {
    addResult(name, 'warn', 'Not found or failed', hint);
  }
}

// 1. Toolchain checks
const nodeMajor = Number(process.versions.node.split('.')[0]);
addResult(
  'node',
  nodeMajor >= 20 ? 'pass' : 'fail',
  `v${process.versions.node}`,
  nodeMajor >= 20 ? null : 'Install Node.js >= 20 (see package.json engines.node).'
);
checkCommand('pnpm', 'pnpm --version', 'Install pnpm@10.11.1 via corepack enable.');
checkCommand('cargo', 'cargo --version', 'Install Rust toolchain via rustup.rs for contract builds.');
checkCommand('stellar-cli', 'stellar --version', 'Install stellar-cli for Soroban contract checks.');

// 2. Workspace env & manifest checks
for (const rel of ['backend/.env.example', 'frontend/.env.example', 'contract/deployment-manifest.json']) {
  const exists = fs.existsSync(path.resolve(process.cwd(), rel));
  addResult(
    `file:${rel}`,
    exists ? 'pass' : 'warn',
    exists ? 'Present' : 'Missing',
    exists ? null : `Ensure ${rel} exists in the repository.`
  );
}

// 3. Optional RPC reachability check
async function checkRpc() {
  if (offlineMode) {
    addResult('soroban-rpc', 'pass', 'Skipped (--offline)', null);
    return;
  }
  const rpcUrl = process.env.NEXT_PUBLIC_SOROBAN_RPC_URL || 'https://soroban-testnet.stellar.org';
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 3000);
    const res = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getHealth' }),
      signal: ctrl.signal,
    });
    clearTimeout(timer);
    addResult('soroban-rpc', res.ok ? 'pass' : 'warn', `HTTP ${res.status} (${rpcUrl})`, res.ok ? null : 'Verify NEXT_PUBLIC_SOROBAN_RPC_URL.');
  } catch (err) {
    addResult('soroban-rpc', 'warn', err?.name === 'AbortError' ? 'Timeout (3s)' : 'Unreachable', 'Pass --offline if working without network access.');
  }
}

await checkRpc();

const hasFailure = results.some((r) => r.status === 'fail');
if (jsonMode) {
  console.log(JSON.stringify({ ok: !hasFailure, checks: results }, null, 2));
} else {
  for (const r of results) {
    const icon = r.status === 'pass' ? 'PASS' : r.status === 'warn' ? 'WARN' : 'FAIL';
    console.log(`[${icon}] ${r.name}: ${r.detail}${r.hint ? ` -> Hint: ${r.hint}` : ''}`);
  }
}

process.exit(hasFailure ? 1 : 0);

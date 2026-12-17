import assert from "node:assert/strict";
import { test } from "node:test";
import { buildProgram } from "../src/cli.js";
import type { Context } from "../src/context.js";
import { contractIdFor, parseManifest } from "../src/manifest.js";
import { CONTRACT } from "./fixtures.js";

const HASH = "ab".repeat(32);

/** Run a command line against a context that records the calls it makes. */
async function run(...argv: string[]) {
  const calls: unknown[][] = [];
  const ops = {
    deployment: { network: "testnet" },
    async mutate(...args: unknown[]) {
      calls.push(["mutate", ...args]);
      return { mode: "dry-run" };
    },
    async read(...args: unknown[]) {
      calls.push(["read", ...args]);
      return null;
    },
  };
  const context = { ops, json: true, contract: () => CONTRACT } as unknown as Context;
  const program = buildProgram(() => context);
  const write = process.stdout.write;
  process.stdout.write = () => true;
  try {
    await program.parseAsync(["node", "inverse-ops", "fee-router", ...argv]);
  } finally {
    process.stdout.write = write;
  }
  return calls;
}

test("fee-router mutations go through the dry-run-by-default path", async () => {
  const cases: Array<[string[], string, string[]]> = [
    [["pause"], "pause", []],
    [["unpause"], "unpause", []],
    [["propose-upgrade", HASH], "propose_upgrade", [HASH]],
    [["upgrade", HASH], "upgrade", [HASH]],
    [["cancel-upgrade"], "cancel_upgrade", []],
  ];
  for (const [argv, method, args] of cases) {
    assert.deepEqual(await run(...argv), [["mutate", CONTRACT, "feeRouter", method, args]]);
  }
});

test("fee-router status only reads", async () => {
  const calls = await run("status");
  assert.ok(calls.some((call) => call[3] === "is_paused"));
  assert.ok(calls.every((call) => call[0] === "read"));
});

test("the fee router id comes from the manifest or --fee-router", () => {
  const manifest = (contracts: object) =>
    parseManifest(
      {
        schemaVersion: 1,
        network: "testnet",
        networkPassphrase: "Test SDF Network ; September 2015",
        rpcUrl: "https://rpc.example",
        contracts,
      },
      "test",
    );
  assert.equal(contractIdFor(manifest({ fee_router: { id: CONTRACT } }), "feeRouter"), CONTRACT);
  assert.equal(contractIdFor(manifest({ "fee-router": { id: CONTRACT } }), "feeRouter"), CONTRACT);
  assert.equal(contractIdFor(manifest({ factory: { id: CONTRACT } }), "feeRouter", CONTRACT), CONTRACT);
  assert.throws(() => contractIdFor(manifest({ factory: { id: CONTRACT } }), "feeRouter"), /--fee-router/);
});

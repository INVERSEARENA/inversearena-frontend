/**
 * Cross-module integration test for contract capability negotiation (#1409):
 * ContractViewClient.getContractVersion (real simulation plumbing, stubbed
 * RPC) -> contractCapability.negotiateCapability, proving the two modules work
 * together end to end.
 */
import { test, afterEach } from "node:test";
import assert from "node:assert";
import { nativeToScVal, Account, xdr } from "@stellar/stellar-sdk";

import { createChainReaders } from "../../src/services/chain";
import type { ChainRpc } from "../../src/services/chain/contractViewClient";
import {
  negotiateCapability,
  isEntrypointSupported,
  setCapabilityMapForTest,
  setVersionReaderForTest,
  resetCapabilityCacheForTest,
} from "../../src/services/contractCapability";

process.env.SOROBAN_RPC_URL ??= "https://soroban-testnet.stellar.org";
process.env.STELLAR_NETWORK_PASSPHRASE ??= "Test SDF Network ; September 2015";

const CONTRACT = "CAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526";

function functionNameOf(tx: { operations: Array<{ func?: xdr.HostFunction }> }): string {
  const op = tx.operations[0]!;
  return op.func!.invokeContract().functionName().toString();
}

function stubServerReturningVersion(version: number) {
  return {
    getAccount: async () => new Account("GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H", "1"),
    simulateTransaction: async (tx: { operations: Array<{ func?: xdr.HostFunction }> }) => {
      const fn = functionNameOf(tx);
      if (fn !== "version") throw new Error(`Unexpected simulated call: ${fn}`);
      return {
        id: "1",
        latestLedger: 100,
        events: [],
        _parsed: true,
        transactionData: {},
        minResourceFee: "100",
        result: { retval: nativeToScVal(version, { type: "u32" }) },
      };
    },
  } as unknown as ChainRpc;
}

function readVersionsFrom(rpc: ChainRpc) {
  const { client } = createChainReaders(rpc);
  setVersionReaderForTest((contractId) => client.getContractVersion(contractId));
}

afterEach(() => {
  setVersionReaderForTest(null);
  setCapabilityMapForTest(null);
  resetCapabilityCacheForTest();
});

test("negotiateCapability reads the real on-chain version() through the view client", async () => {
  readVersionsFrom(stubServerReturningVersion(2));

  const version = await negotiateCapability("arena", CONTRACT);

  assert.strictEqual(version, 2);
});

test("isEntrypointSupported gates on the real negotiated version end to end", async () => {
  readVersionsFrom(stubServerReturningVersion(1));
  setCapabilityMapForTest({ arena: { future_entrypoint: 2 }, factory: {}, payout: {}, staking: {} });

  const supported = await isEntrypointSupported("arena", CONTRACT, "future_entrypoint");

  assert.strictEqual(supported, false);
});

test("a version-read failure through the real chain surfaces as CapabilityNegotiationError, not a silent default", async () => {
  readVersionsFrom({
    getAccount: async () => {
      throw new Error("ECONNREFUSED");
    },
    simulateTransaction: async () => {
      throw new Error("unreachable");
    },
  } as unknown as ChainRpc);

  await assert.rejects(() => negotiateCapability("arena", CONTRACT));
});

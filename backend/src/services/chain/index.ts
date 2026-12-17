/**
 * Production wiring for the chain readers (#1930).
 *
 * Readers take their client, and the client its RPC, through constructors.
 * This module only supplies the defaults services fall back to when nothing is
 * injected; tests build their own with `createChainReaders(stubRpc)`.
 */

import { ArenaReader } from "./arenaReader";
import { ContractViewClient, type ChainRpc } from "./contractViewClient";
import type { LedgerEntrySource } from "../ledgerEntryReader";
import { FactoryReader } from "./factoryReader";
import { OracleReader } from "./oracleReader";
import { StakingReader } from "./stakingReader";

export interface ChainReaders {
  client: ContractViewClient;
  arena: ArenaReader;
  factory: FactoryReader;
  staking: StakingReader;
  oracle: OracleReader;
}

export function createChainReaders(rpc: ChainRpc): ChainReaders {
  const client = new ContractViewClient(rpc);
  return {
    client,
    arena: new ArenaReader(client),
    factory: new FactoryReader(client),
    staking: new StakingReader(client),
    oracle: new OracleReader(client),
  };
}

/**
 * The shared gateway over the backend's RPC pool, opened on first use.
 *
 * Loaded lazily because it crosses into the frontend package, whose `@/`
 * alias the backend's own runners cannot resolve (#1495).
 */
function openGateway(): ChainRpc {
  const load = async () => {
    const [{ StellarRpcGateway }, { getBackendRpcPool }] = await Promise.all([
      import("../../../../frontend/src/shared/lib/stellar/stellarRpcGateway"),
      import("../rpcPool"),
    ]);
    return new StellarRpcGateway(getBackendRpcPool());
  };
  let opened: ReturnType<typeof load> | undefined;
  const gateway = () => (opened ??= load());
  return {
    getAccount: async (publicKey, caller) => (await gateway()).getAccount(publicKey, caller),
    simulateTransaction: async (tx) => (await gateway()).simulateTransaction(tx),
    getLatestLedger: async () => (await gateway()).getLatestLedger(),
    getEvents: async (request) => (await gateway()).getEvents(request),
    // The SDK returns parsed entries, not the base64 `xdr` this type promises, so
    // ledgerEntryReader finds nothing to decode and the winner read simulates.
    getLedgerEntries: async (keys) =>
      (await gateway()).getLedgerEntries(keys) as unknown as ReturnType<
        LedgerEntrySource["getLedgerEntries"]
      >,
  };
}

let defaults: ChainReaders | null = null;

export function getChainReaders(): ChainReaders {
  return (defaults ??= createChainReaders(openGateway()));
}

/** Cancel in-flight reads and refuse new ones; called on shutdown. */
export function closeChainReaders(): void {
  getChainReaders().client.close();
}

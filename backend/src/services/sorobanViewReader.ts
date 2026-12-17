/**
 * Read-only Soroban contract view calls (#1901, #1903).
 *
 * One small, shared simulation helper for backend services that need on-chain
 * state without a state-changing path: the jackpot balance reconciliation and
 * the vault shortfall worker's reserve reads. Reads sign nothing, go through
 * the shared Soroban circuit breaker, and surface contract errors as ordinary
 * exceptions so callers can degrade (cache, alert) instead of crashing.
 */

import {
  Account,
  Address,
  BASE_FEE,
  Contract,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
} from "@stellar/stellar-sdk";
import { env } from "../config/env";
import { getSorobanBreaker } from "../utils/circuitBreaker";

const NULL_ACCOUNT = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

export interface SorobanViewConfig {
  rpcUrl: string;
  networkPassphrase: string;
}

export function sorobanViewConfigFromEnv(): SorobanViewConfig {
  return {
    rpcUrl: env.SOROBAN_RPC_URL ?? "https://soroban-testnet.stellar.org",
    networkPassphrase:
      env.STELLAR_NETWORK_PASSPHRASE ?? "Test SDF Network ; September 2015",
  };
}

/**
 * Simulate `method` on `contractId` and decode the return value.
 *
 * `args` accepts Address/bigint/string values encoded as i128/address ScVals;
 * view entrypoints in this repo take at most one such argument.
 */
export async function callContractView<T = unknown>(
  config: SorobanViewConfig,
  contractId: string,
  method: string,
  args: ReadonlyArray<Address | bigint | string> = [],
): Promise<T | undefined> {
  const server = new rpc.Server(config.rpcUrl, { allowHttp: false });
  const encoded = args.map((arg) => {
    if (arg instanceof Address) return arg.toScVal();
    if (typeof arg === "bigint") return nativeToScVal(arg, { type: "i128" });
    return nativeToScVal(arg);
  });
  const operation = new Contract(contractId).call(method, ...encoded);
  const tx = new TransactionBuilder(new Account(NULL_ACCOUNT, "0"), {
    fee: BASE_FEE,
    networkPassphrase: config.networkPassphrase,
  })
    .addOperation(operation)
    .setTimeout(30)
    .build();

  const sim = await getSorobanBreaker().fire(() => server.simulateTransaction(tx));
  if (rpc.Api.isSimulationError(sim)) {
    throw new Error(`${method} on ${contractId} failed: ${sim.error.split("\n")[0]}`);
  }
  const retval = (sim as rpc.Api.SimulateTransactionSuccessResponse).result?.retval;
  return retval === undefined ? undefined : (scValToNative(retval) as T);
}

/** Coerce a decoded numeric view result into a bigint without float drift. */
export function viewResultToBigInt(value: unknown): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "number") return BigInt(Math.trunc(value));
  if (typeof value === "string" && /^-?\d+$/.test(value)) return BigInt(value);
  return 0n;
}

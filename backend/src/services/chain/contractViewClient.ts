/**
 * Typed view-call layer for read-only Soroban contract calls (#1930).
 *
 * Owns everything a read needs apart from domain mapping: building the
 * unsigned transaction, simulating it, the RPC allowlist and response-size
 * guards, single-flight coalescing, tracing, outcome metrics, error mapping
 * and shutdown cancellation. The per-contract readers in this directory are
 * built on it and only describe functions, arguments and decoding.
 */

import {
  Contract,
  Keypair,
  TransactionBuilder,
  scValToNative,
  type Account,
  type rpc,
  type Transaction,
  type xdr,
} from "@stellar/stellar-sdk";
import { env } from "../../config/env";
import {
  assertAllowedRpcUrl,
  getStellarConfig,
  RPC_MAX_RESPONSE_BYTES,
} from "../../config/stellarConfig";
// Imported from the domain module, not the `utils/metrics` facade, which pulls
// in the queue layer.
import { onChainReadOutcomesTotal } from "../../metrics/domains/soroban.metrics";
import {
  buildProvenance,
  classifyReadFailure,
  isRetryableErrorCode,
  unavailableRead,
  verifiedRead,
  type OnChainReadResult,
} from "../../types/onChainRead";
import {
  getSorobanSimulationSingleFlight,
  SorobanSimulationSingleFlight,
} from "../../utils/sorobanSimulationSingleFlight";
import { setSorobanSpanLedger, withSorobanRpcSpan } from "../../utils/sorobanTracing";
import type { LedgerEntrySource } from "../ledgerEntryReader";

/**
 * The RPC surface the client needs, injected through its constructor.
 *
 * Only the first two methods are required. Without `getLatestLedger` there is
 * no ledger to key on, so reads are not coalesced and provenance records an
 * unknown ledger rather than inventing one.
 */
export interface ChainRpc {
  getAccount(publicKey: string, caller: string): Promise<Account>;
  simulateTransaction(tx: Transaction): Promise<rpc.Api.SimulateTransactionResponse>;
  getLatestLedger?(): Promise<number>;
  getEvents?(request: rpc.Api.GetEventsRequest): Promise<rpc.Api.GetEventsResponse>;
  getLedgerEntries?: LedgerEntrySource["getLedgerEntries"];
}

/** Arguments, or a thunk when building them can itself fail (bad address). */
export type ViewArgs = xdr.ScVal[] | (() => xdr.ScVal[]);

/** A decoded value plus the ledger it was observed against (when known). */
export interface ViewObservation<T> {
  value: T;
  ledgerSequence: number | null;
}

/**
 * Raised when an on-chain read fails for a transient/infrastructure reason
 * (RPC timeout, simulation error, malformed response) as opposed to the
 * contract legitimately reporting "no value yet".
 *
 * Callers MUST NOT convert this into a benign empty/null result: an empty
 * player list means "everyone was eliminated" and a null winner means "game
 * still in progress", both of which are irreversible state transitions.
 */
export class OnChainReadError extends Error {
  constructor(
    readonly functionName: string,
    readonly contractId: string,
    override readonly cause?: unknown,
  ) {
    super(
      `On-chain read failed for ${functionName} on ${contractId}: ` +
        (cause instanceof Error ? cause.message : String(cause)),
    );
    this.name = "OnChainReadError";
  }
}

/** The failure underneath a `call` error, for readers that map it themselves. */
export function readFailureCause(error: unknown): unknown {
  return error instanceof OnChainReadError ? error.cause : error;
}

let sourcePublicKey: string | null = null;

/**
 * A dummy public key used as the simulation source for read-only calls.
 * Does not need funds — Soroban simulates without submitting.
 */
function getSourcePublicKey(): string {
  const secret = env.ARENA_SIM_SOURCE_SECRET;
  sourcePublicKey ??= (secret ? Keypair.fromSecret(secret) : Keypair.random()).publicKey();
  return sourcePublicKey;
}

export class ContractViewClient {
  private closed: Error | null = null;
  private readonly inFlight = new Set<(reason: Error) => void>();

  constructor(private readonly rpc: ChainRpc) {}

  /**
   * Call a view function and decode its return value.
   *
   * @throws OnChainReadError on any RPC, simulation or decoding failure.
   */
  async call<T>(
    contractId: string,
    fn: string,
    args: ViewArgs,
    decoder: (value: unknown) => T,
  ): Promise<T> {
    return this.mapped(fn, contractId, async () => {
      return decoder((await this.simulate(contractId, fn, args)).value);
    });
  }

  /** Like {@link call}, but a failure is a typed `unavailable` result (#1519). */
  async read<T>(
    contractId: string,
    fn: string,
    args: ViewArgs,
    decoder: (value: unknown) => T,
  ): Promise<OnChainReadResult<T>> {
    return this.readAs(fn, contractId, async () => {
      const { value, ledgerSequence } = await this.simulate(contractId, fn, args);
      return { value: decoder(value), ledgerSequence };
    });
  }

  /**
   * Turn a read made of one or more {@link simulate} calls into one typed
   * result, reported under `name`. Never rejects for a failed read.
   */
  async readAs<T>(
    name: string,
    contractId: string,
    observe: () => Promise<ViewObservation<T>>,
  ): Promise<OnChainReadResult<T>> {
    const network = getStellarConfig().networkPassphrase;
    try {
      const { value, ledgerSequence } = await this.recorded(name, observe);
      return verifiedRead(
        value,
        buildProvenance({ functionName: name, contractId, network, ledgerSequence }),
      );
    } catch (error) {
      const failure = classifyReadFailure(error);
      return unavailableRead(
        buildProvenance({
          functionName: name,
          contractId,
          network,
          ledgerSequence: null,
          retryable: isRetryableErrorCode(failure.code),
        }),
        failure.code,
        failure.message,
      );
    }
  }

  /** Simulate a view call and return its native value. Errors are unmapped. */
  async simulate(
    contractId: string,
    fn: string,
    args: ViewArgs = [],
  ): Promise<ViewObservation<unknown>> {
    const config = getStellarConfig();
    // Every URL, not just the primary: the pool can fail over to any of them.
    if (!config.sorobanRpcUrls.every((url) => assertAllowedRpcUrl(url))) {
      throw new OnChainReadError(fn, contractId, "RPC_URL_NOT_ALLOWED");
    }
    const scArgs = typeof args === "function" ? args() : args;

    const run = async (): Promise<unknown> => {
      const source = await this.send(() =>
        this.rpc.getAccount(getSourcePublicKey(), `simulateViewCall.${fn}`),
      );
      const tx = new TransactionBuilder(source, {
        fee: "100",
        networkPassphrase: config.networkPassphrase,
      })
        .addOperation(new Contract(contractId).call(fn, ...scArgs))
        .setTimeout(60)
        .build();

      const result = await withSorobanRpcSpan(
        { method: "simulateTransaction", contractId, fn },
        async (span) => {
          const res = await this.send(() => this.rpc.simulateTransaction(tx));
          if ("latestLedger" in res) setSorobanSpanLedger(span, res.latestLedger);
          return res;
        },
      );

      if ("error" in result) {
        throw new Error(`Simulation error for ${fn}: ${result.error}`);
      }
      if (!result.result) {
        throw new Error(`Simulation returned no result for ${fn}`);
      }
      if (JSON.stringify(result).length > RPC_MAX_RESPONSE_BYTES) {
        throw new OnChainReadError(fn, contractId, "RPC_RESPONSE_TOO_LARGE");
      }
      return scValToNative(result.result.retval);
    };

    if (!this.rpc.getLatestLedger) return { value: await run(), ledgerSequence: null };

    const ledgerSequence = await this.getLatestLedger();
    const key = SorobanSimulationSingleFlight.buildKey({
      network: config.networkPassphrase,
      ledgerSequence,
      contractId,
      functionName: fn,
      args: scArgs,
    });
    return { value: await getSorobanSimulationSingleFlight().run(key, run), ledgerSequence };
  }

  /**
   * Read a deployed contract's `version()`.
   *
   * Propagates failures instead of defaulting: capability negotiation (#1409)
   * must not treat an unreachable or pre-version deployment as a known version.
   */
  getContractVersion(contractId: string): Promise<number> {
    return this.call(contractId, "version", [], Number);
  }

  getLatestLedger(): Promise<number> {
    return this.send(() => {
      if (!this.rpc.getLatestLedger) throw new Error("RPC does not support getLatestLedger");
      return this.rpc.getLatestLedger();
    });
  }

  /** Fetch one page of a contract's raw events. */
  getEvents(
    contractId: string,
    page: { cursor: string } | { startLedger: number },
    limit: number,
  ): Promise<rpc.Api.GetEventsResponse> {
    const request: rpc.Api.GetEventsRequest = {
      filters: [{ type: "contract", contractIds: [contractId] }],
      ...page,
      limit,
    };
    return this.mapped("getEvents", contractId, () =>
      withSorobanRpcSpan(
        {
          method: "getEvents",
          contractId,
          fn: "getEvents",
          ...("startLedger" in page ? { ledger: page.startLedger } : {}),
        },
        async (span) => {
          const res = await this.send(() => {
            if (!this.rpc.getEvents) throw new Error("RPC does not support getEvents");
            return this.rpc.getEvents(request);
          });
          setSorobanSpanLedger(span, res.latestLedger);
          return res;
        },
      ),
    );
  }

  /** Source for batched ledger-entry reads (#1768), or null if unsupported. */
  ledgerEntrySource(): LedgerEntrySource | null {
    const { rpc } = this;
    if (!rpc.getLedgerEntries) return null;
    return { getLedgerEntries: (keys) => this.send(() => rpc.getLedgerEntries!(keys)) };
  }

  /**
   * Cancel in-flight reads and refuse new ones. Cancelled reads fail like any
   * other infrastructure failure, so none is mistaken for an empty value.
   */
  close(): void {
    if (this.closed) return;
    this.closed = new Error("Chain reads cancelled: backend is shutting down");
    for (const reject of this.inFlight) reject(this.closed);
    this.inFlight.clear();
  }

  /**
   * Run one RPC request, settling early if the client closes. The SDK takes no
   * abort signal, so the abandoned request finishes in the background.
   */
  private send<T>(request: () => Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(this.closed);
    return new Promise<T>((resolve, reject) => {
      this.inFlight.add(reject);
      Promise.resolve()
        .then(request)
        .then(resolve, reject)
        .finally(() => this.inFlight.delete(reject));
    });
  }

  private async mapped<T>(fn: string, contractId: string, op: () => Promise<T>): Promise<T> {
    try {
      return await this.recorded(fn, op);
    } catch (error) {
      throw new OnChainReadError(fn, contractId, error);
    }
  }

  private async recorded<T>(name: string, op: () => Promise<T>): Promise<T> {
    try {
      const value = await op();
      onChainReadOutcomesTotal.inc({ function: name, outcome: "verified", retryable: "false" });
      return value;
    } catch (error) {
      const retryable = isRetryableErrorCode(classifyReadFailure(error).code);
      onChainReadOutcomesTotal.inc({
        function: name,
        outcome: "unavailable",
        retryable: String(retryable),
      });
      throw error;
    }
  }
}

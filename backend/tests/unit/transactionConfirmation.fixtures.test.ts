import type { Job } from "bullmq";
import { xdr } from "@stellar/stellar-sdk";
import { InMemoryTransactionRepository } from "../../src/repositories/inMemoryTransactionRepository";
import { TransactionState } from "../../src/domain/transactionState";
import {
  TransactionStateMachine,
  type ChainTransactionStatusResponse,
  type TransactionChainClient,
} from "../../src/services/transactionStateMachine";
import { createHorizonHistoryClient } from "../../src/services/rpcPool";
import { reconcileSubmittedTransaction } from "../../src/workers/txReconciler";
import type { ConfirmJobData } from "../../src/queues/txQueue";
import type { PaymentService } from "../../src/services/paymentService";
import type { TransactionRecord } from "../../src/types/payment";

/**
 * Recorded Soroban RPC `getTransaction` JSON-RPC response fixtures (#1968).
 */
const RECORDED_RPC_FIXTURES: Record<string, ChainTransactionStatusResponse> = {
  hash_success_fixture: {
    status: "SUCCESS",
    ledger: 612045,
    latestLedger: 612050,
    oldestLedger: 600000,
    resultXdr: "AAAAAAAAAGQAAAAAAAAAAQAAAAAAAAAYAAAAAAAAAAA=",
    resultMetaXdr: "AAAAAwAAAAAAAAAAAAAAAQAAAAk=",
  },
  hash_failed_fixture: {
    status: "FAILED",
    ledger: 612046,
    latestLedger: 612050,
    oldestLedger: 600000,
    resultXdr: new xdr.TransactionResult({
      feeCharged: xdr.Int64.fromString("200"),
      result: xdr.TransactionResultResult.txFailed([
        xdr.OperationResult.opInner(
          xdr.OperationResultTr.invokeHostFunction(
            xdr.InvokeHostFunctionResult.invokeHostFunctionMalformed(),
          ),
        ),
      ]),
      ext: new xdr.TransactionResultExt(0),
    }).toXDR("base64"),
    resultMetaXdr: "AAAAAwAAAAAAAAAAAAAAAQAAAAo=",
  },
  hash_pending_not_found: {
    status: "NOT_FOUND",
    latestLedger: 612050,
    oldestLedger: 600000,
  },
  hash_pruned_rpc_horizon_hit: {
    status: "NOT_FOUND",
    latestLedger: 620000,
    oldestLedger: 615000,
  },
};

function makeFixtureRecord(id: string, txHash: string, overrides: Partial<TransactionRecord> = {}): TransactionRecord {
  const created = new Date("2026-12-19T00:00:00.000Z");
  return {
    id,
    payoutId: `payout-${id}`,
    arenaId: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4",
    idempotencyKey: `idem-${id}`,
    sourceAccount: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
    destinationAccount: "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBQ7S",
    asset: "XLM",
    amountStroops: "50000000",
    nonce: Math.floor(Math.abs(id.split("").reduce((acc, ch) => acc * 31 + ch.charCodeAt(0), 7))),
    status: "submitted",
    unsignedXdr: "UNSIGNED_FIXTURE",
    signedXdr: "SIGNED_FIXTURE",
    txHash,
    errorMessage: null,
    attempts: 1,
    createdAt: created,
    updatedAt: created,
    confirmedAt: null,
    confirmedLedger: null,
    resultMetaXdr: null,
    resubmissionEligible: false,
    maxTimeUnix: Math.floor(new Date("2026-12-19T00:05:00.000Z").getTime() / 1000),
    maxLedger: 612100,
    ...overrides,
  };
}

function makeReconcileJob(transactionId: string): Job<ConfirmJobData> {
  return {
    id: `job-${transactionId}`,
    name: "confirm",
    data: { transactionId },
    attemptsMade: 1,
    opts: { attempts: 10 },
  } as Job<ConfirmJobData>;
}

describe("Transaction confirmation integration with recorded RPC fixtures (#1968)", () => {
  const fixtureRpcClient: TransactionChainClient = {
    async getTransaction(hash: string): Promise<ChainTransactionStatusResponse> {
      const fixture = RECORDED_RPC_FIXTURES[hash];
      if (!fixture) {
        return { status: "NOT_FOUND", latestLedger: 612050, oldestLedger: 600000 };
      }
      return fixture;
    },
  };

  it("reconciles SUCCESS, FAILED, pending NOT_FOUND, and Horizon fallback fixtures end-to-end", async () => {
    const repo = new InMemoryTransactionRepository();
    await repo.insert(makeFixtureRecord("tx-ok", "hash_success_fixture"));
    await repo.insert(makeFixtureRecord("tx-fail", "hash_failed_fixture"));
    await repo.insert(makeFixtureRecord("tx-wait", "hash_pending_not_found"));
    await repo.insert(
      makeFixtureRecord("tx-pruned", "hash_pruned_rpc_horizon_hit", {
        maxLedger: 612100,
      }),
    );

    const mockFetch = jest.fn(async (url: string | URL | Request) => {
      const urlStr = String(url);
      if (urlStr.endsWith("/transactions/hash_pruned_rpc_horizon_hit")) {
        return {
          status: 200,
          ok: true,
          json: async () => ({
            successful: true,
            ledger: 612080,
            result_meta_xdr: "HORIZON_RECORDED_META_XDR",
          }),
        } as Response;
      }
      return { status: 404, ok: false, json: async () => ({}) } as Response;
    }) as unknown as typeof fetch;

    const historyClient = createHorizonHistoryClient("https://horizon-testnet.stellar.org", mockFetch);
    const machine = new TransactionStateMachine(repo, {
      chainClient: fixtureRpcClient,
      historyClient,
      now: () => new Date("2026-12-19T00:02:00.000Z"),
    });
    const dummyPaymentService = {} as PaymentService;

    // 1. SUCCESS fixture completes cleanly and persists ledger + meta
    await expect(
      reconcileSubmittedTransaction(makeReconcileJob("tx-ok"), dummyPaymentService, machine),
    ).resolves.toBeUndefined();
    const okRow = await repo.findById("tx-ok");
    expect(okRow?.status).toBe(TransactionState.CONFIRMED);
    expect(okRow?.confirmedLedger).toBe(612045);
    expect(okRow?.resultMetaXdr).toBe("AAAAAwAAAAAAAAAAAAAAAQAAAAk=");

    // 2. FAILED fixture completes cleanly and persists decoded invokeHostFunction error
    await expect(
      reconcileSubmittedTransaction(makeReconcileJob("tx-fail"), dummyPaymentService, machine),
    ).resolves.toBeUndefined();
    const failRow = await repo.findById("tx-fail");
    expect(failRow?.status).toBe(TransactionState.FAILED);
    expect(failRow?.errorMessage).toContain("invokeHostFunction:invokeHostFunctionMalformed");

    // 3. Pending NOT_FOUND within validity window keeps SUBMITTED and asks reconciler to retry
    await expect(
      reconcileSubmittedTransaction(makeReconcileJob("tx-wait"), dummyPaymentService, machine),
    ).rejects.toThrow("Transaction tx-wait still pending on-chain");
    expect((await repo.findById("tx-wait"))?.status).toBe(TransactionState.SUBMITTED);

    // 4. Pruned RPC NOT_FOUND falls back to Horizon history fixture and confirms
    await expect(
      reconcileSubmittedTransaction(makeReconcileJob("tx-pruned"), dummyPaymentService, machine),
    ).resolves.toBeUndefined();
    const prunedRow = await repo.findById("tx-pruned");
    expect(prunedRow?.status).toBe(TransactionState.CONFIRMED);
    expect(prunedRow?.confirmedLedger).toBe(612080);
    expect(prunedRow?.resultMetaXdr).toBe("HORIZON_RECORDED_META_XDR");
  });
});

import { xdr } from "@stellar/stellar-sdk";
import { InMemoryTransactionRepository } from "../../src/repositories/inMemoryTransactionRepository";
import { TransactionState } from "../../src/domain/transactionState";
import {
  TransactionStateMachine,
  decodeOnChainFailure,
  type ChainTransactionStatusResponse,
  type PayoutIdempotencyChecker,
  type TransactionChainClient,
} from "../../src/services/transactionStateMachine";
import type { TransactionHistoryClient } from "../../src/services/rpcPool";
import { auditSimulatedConfirmations } from "../../src/scripts/auditSimulatedConfirmations";
import type { TransactionRecord } from "../../src/types/payment";

function makeRecord(overrides: Partial<TransactionRecord> = {}): TransactionRecord {
  const created = new Date("2026-12-19T00:00:00.000Z");
  return {
    id: "tx-1968-1",
    payoutId: "payout-arena-1968",
    arenaId: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4",
    idempotencyKey: "idem-1968-1",
    sourceAccount: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
    destinationAccount: "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBQ7S",
    asset: "USDC",
    amountStroops: "10000000",
    nonce: 1,
    status: "submitted",
    unsignedXdr: "AAAA_MOCK_UNSIGNED",
    signedXdr: "AAAA_MOCK_SIGNED",
    txHash: "abc123deadbeef",
    errorMessage: null,
    attempts: 1,
    createdAt: created,
    updatedAt: created,
    confirmedAt: null,
    confirmedLedger: null,
    resultMetaXdr: null,
    resubmissionEligible: false,
    maxTimeUnix: null,
    maxLedger: null,
    ...overrides,
  };
}

function buildFailedInvokeResultXdr(): string {
  const invokeFailure = xdr.InvokeHostFunctionResult.invokeHostFunctionTrapped();
  const opResult = xdr.OperationResult.opInner(
    xdr.OperationResultTr.invokeHostFunction(invokeFailure),
  );
  const txResult = new xdr.TransactionResult({
    feeCharged: xdr.Int64.fromString("100"),
    result: xdr.TransactionResultResult.txFailed([opResult]),
    ext: new xdr.TransactionResultExt(0),
  });
  return txResult.toXDR("base64");
}

describe("TransactionStateMachine.confirmSubmitted (#1968)", () => {
  it("maps RPC SUCCESS to CONFIRMED and records ledger and resultMetaXdr", async () => {
    const repo = new InMemoryTransactionRepository();
    await repo.insert(makeRecord());

    const fixedNow = new Date("2026-12-19T00:01:00.000Z");
    const chainClient: TransactionChainClient = {
      getTransaction: jest.fn(async (): Promise<ChainTransactionStatusResponse> => ({
        status: "SUCCESS",
        ledger: 543210,
        resultMetaXdr: "META_XDR_BASE64_PAYLOAD",
      })),
    };

    const machine = new TransactionStateMachine(repo, {
      chainClient,
      now: () => fixedNow,
    });

    const status = await machine.confirmSubmitted("tx-1968-1");
    expect(status).toBe(TransactionState.CONFIRMED);
    expect(chainClient.getTransaction).toHaveBeenCalledWith("abc123deadbeef");

    const updated = await repo.findById("tx-1968-1");
    expect(updated?.status).toBe(TransactionState.CONFIRMED);
    expect(updated?.confirmedLedger).toBe(543210);
    expect(updated?.resultMetaXdr).toBe("META_XDR_BASE64_PAYLOAD");
    expect(updated?.confirmedAt).toEqual(fixedNow);
    expect(updated?.errorMessage).toBeNull();
    expect(updated?.resubmissionEligible).toBe(false);
  });

  it("maps RPC FAILED to FAILED with decoded contract error from resultXdr", async () => {
    const repo = new InMemoryTransactionRepository();
    await repo.insert(makeRecord());

    const failedXdr = buildFailedInvokeResultXdr();
    const chainClient: TransactionChainClient = {
      getTransaction: jest.fn(async (): Promise<ChainTransactionStatusResponse> => ({
        status: "FAILED",
        ledger: 543215,
        resultXdr: failedXdr,
        resultMetaXdr: "FAILED_META_XDR",
      })),
    };

    const machine = new TransactionStateMachine(repo, { chainClient });
    const status = await machine.confirmSubmitted("tx-1968-1");

    expect(status).toBe(TransactionState.FAILED);
    const updated = await repo.findById("tx-1968-1");
    expect(updated?.status).toBe(TransactionState.FAILED);
    expect(updated?.confirmedLedger).toBe(543215);
    expect(updated?.resultMetaXdr).toBe("FAILED_META_XDR");
    expect(updated?.errorMessage).toContain("invokeHostFunction:invokeHostFunctionTrapped");
  });

  it("keeps status SUBMITTED on NOT_FOUND while within maxTime/validity bounds", async () => {
    const repo = new InMemoryTransactionRepository();
    const created = new Date("2026-12-19T00:00:00.000Z");
    await repo.insert(
      makeRecord({
        createdAt: created,
        updatedAt: created,
        maxTimeUnix: Math.floor(new Date("2026-12-19T00:10:00.000Z").getTime() / 1000),
      }),
    );

    const chainClient: TransactionChainClient = {
      getTransaction: jest.fn(async () => ({
        status: "NOT_FOUND",
        latestLedger: 543220,
      })),
    };

    const machine = new TransactionStateMachine(repo, {
      chainClient,
      now: () => new Date("2026-12-19T00:02:00.000Z"),
    });

    const status = await machine.confirmSubmitted("tx-1968-1");
    expect(status).toBe(TransactionState.SUBMITTED);

    const unchanged = await repo.findById("tx-1968-1");
    expect(unchanged?.status).toBe(TransactionState.SUBMITTED);
    expect(unchanged?.resubmissionEligible).toBe(false);
  });

  it("marks FAILED and resubmissionEligible when NOT_FOUND passes maxTime or maxLedger", async () => {
    const repo = new InMemoryTransactionRepository();
    await repo.insert(
      makeRecord({
        maxLedger: 543200,
      }),
    );

    const chainClient: TransactionChainClient = {
      getTransaction: jest.fn(async () => ({
        status: "NOT_FOUND",
        latestLedger: 543250,
      })),
    };

    const machine = new TransactionStateMachine(repo, {
      chainClient,
      now: () => new Date("2026-12-19T00:01:00.000Z"),
    });

    const status = await machine.confirmSubmitted("tx-1968-1");
    expect(status).toBe(TransactionState.FAILED);

    const updated = await repo.findById("tx-1968-1");
    expect(updated?.status).toBe(TransactionState.FAILED);
    expect(updated?.resubmissionEligible).toBe(true);
    expect(updated?.errorMessage).toContain("expired");
  });

  it("falls back to Horizon history lookup when RPC retention window is shorter than reconciler delay", async () => {
    const repo = new InMemoryTransactionRepository();
    await repo.insert(
      makeRecord({
        createdAt: new Date("2026-12-17T00:00:00.000Z"),
        updatedAt: new Date("2026-12-17T00:00:00.000Z"),
        maxLedger: 500000,
      }),
    );

    const chainClient: TransactionChainClient = {
      getTransaction: jest.fn(async () => ({
        status: "NOT_FOUND",
        oldestLedger: 520000,
        latestLedger: 543250,
      })),
    };
    const historyClient: TransactionHistoryClient = {
      getTransaction: jest.fn(async () => ({
        status: "SUCCESS",
        ledger: 499990,
        resultMetaXdr: "HORIZON_META_XDR",
      })),
    };

    const machine = new TransactionStateMachine(repo, {
      chainClient,
      historyClient,
      now: () => new Date("2026-12-19T00:00:00.000Z"),
    });

    const status = await machine.confirmSubmitted("tx-1968-1");
    expect(status).toBe(TransactionState.CONFIRMED);
    expect(historyClient.getTransaction).toHaveBeenCalledWith("abc123deadbeef");

    const updated = await repo.findById("tx-1968-1");
    expect(updated?.confirmedLedger).toBe(499990);
    expect(updated?.resultMetaXdr).toBe("HORIZON_META_XDR");
  });

  it("marks SUBMITTED record with missing txHash as FAILED and eligible for resubmission", async () => {
    const repo = new InMemoryTransactionRepository();
    await repo.insert(makeRecord({ txHash: null }));

    const chainClient: TransactionChainClient = {
      getTransaction: jest.fn(),
    };

    const machine = new TransactionStateMachine(repo, { chainClient });
    const status = await machine.confirmSubmitted("tx-1968-1");

    expect(status).toBe(TransactionState.FAILED);
    expect(chainClient.getTransaction).not.toHaveBeenCalled();

    const updated = await repo.findById("tx-1968-1");
    expect(updated?.errorMessage).toContain("missing txHash");
    expect(updated?.resubmissionEligible).toBe(true);
  });

  it("checks payout_id idempotency before allowing resubmission and prevents double-pay", async () => {
    const repo = new InMemoryTransactionRepository();
    await repo.insert(
      makeRecord({
        status: "failed",
        resubmissionEligible: true,
        errorMessage: "Transaction expired: NOT_FOUND after validity bounds",
      }),
    );

    const settledChecker: PayoutIdempotencyChecker = {
      isPayoutSettled: jest.fn(async () => true),
    };

    const machine = new TransactionStateMachine(repo, {
      payoutIdempotencyChecker: settledChecker,
    });

    const blocked = await machine.prepareSafeResubmission("tx-1968-1");
    expect(blocked).toEqual({
      eligible: false,
      reason: "already_settled_on_chain",
      status: TransactionState.CONFIRMED,
    });
    expect(settledChecker.isPayoutSettled).toHaveBeenCalledWith("payout-arena-1968");

    const reconciled = await repo.findById("tx-1968-1");
    expect(reconciled?.status).toBe(TransactionState.CONFIRMED);
    expect(reconciled?.resubmissionEligible).toBe(false);
  });

  it("permits safe resubmission when payout_id is confirmed unsettled on-chain", async () => {
    const repo = new InMemoryTransactionRepository();
    await repo.insert(
      makeRecord({
        status: "failed",
        resubmissionEligible: true,
        errorMessage: "Transaction expired: NOT_FOUND after validity bounds",
      }),
    );

    const unsettledChecker: PayoutIdempotencyChecker = {
      isPayoutSettled: jest.fn(async () => false),
    };

    const machine = new TransactionStateMachine(repo, {
      payoutIdempotencyChecker: unsettledChecker,
    });

    const allowed = await machine.prepareSafeResubmission("tx-1968-1");
    expect(allowed).toEqual({
      eligible: true,
      reason: "safe_to_rebuild",
      status: TransactionState.FAILED,
    });
  });

  it("decodes explicit errorMessage and falls back gracefully on malformed XDR", () => {
    expect(
      decodeOnChainFailure({ status: "FAILED", errorMessage: "ContractError(7): AlreadyPaid" }),
    ).toBe("ContractError(7): AlreadyPaid");
    expect(
      decodeOnChainFailure({ status: "FAILED", resultXdr: "not-valid-xdr" }),
    ).toBe("Transaction failed on-chain");
  });
});

describe("auditSimulatedConfirmations (#1968)", () => {
  it("flags historical rows inside the window that lack on-chain provenance", () => {
    const records: TransactionRecord[] = [
      // Simulated CONFIRMED (no ledger, no meta) inside window -> FLAGGED
      makeRecord({
        id: "tx-sim-confirmed",
        payoutId: "p-1",
        idempotencyKey: "k-1",
        status: "confirmed",
        updatedAt: new Date("2026-12-10T12:00:00.000Z"),
        confirmedLedger: null,
        resultMetaXdr: null,
      }),
      // Simulated FAILED (no ledger, no meta, no errorMessage) inside window -> FLAGGED
      makeRecord({
        id: "tx-sim-failed",
        payoutId: "p-2",
        idempotencyKey: "k-2",
        status: "failed",
        updatedAt: new Date("2026-12-11T08:00:00.000Z"),
        confirmedLedger: null,
        resultMetaXdr: null,
        errorMessage: null,
      }),
      // Real RPC-confirmed row inside window -> NOT flagged
      makeRecord({
        id: "tx-real-confirmed",
        payoutId: "p-3",
        idempotencyKey: "k-3",
        status: "confirmed",
        updatedAt: new Date("2026-12-12T08:00:00.000Z"),
        confirmedLedger: 550000,
        resultMetaXdr: "REAL_META_XDR",
      }),
      // Outside window -> NOT flagged
      makeRecord({
        id: "tx-outside",
        payoutId: "p-4",
        idempotencyKey: "k-4",
        status: "confirmed",
        updatedAt: new Date("2026-12-01T00:00:00.000Z"),
        confirmedLedger: null,
        resultMetaXdr: null,
      }),
    ];

    const report = auditSimulatedConfirmations(records, {
      from: new Date("2026-12-09T00:00:00.000Z"),
      to: new Date("2026-12-15T00:00:00.000Z"),
    });

    expect(report.scannedCount).toBe(4);
    expect(report.flaggedCount).toBe(2);
    expect(report.flagged.map((f) => f.id)).toEqual(["tx-sim-confirmed", "tx-sim-failed"]);
  });
});

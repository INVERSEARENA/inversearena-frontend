import { Address, TransactionBuilder, rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import type { Transaction } from "@stellar/stellar-sdk";
const { Api, Server } = rpc;
import { z } from "zod";

import { getChainReaders } from "./chain";
import type { ArenaReader } from "./chain/arenaReader";
import { requireReadValue } from "../types/onChainRead";
import { getPaymentConfig, type PaymentConfig } from "../config/paymentConfig";
import type { TransactionRepository } from "../repositories/transactionRepository";
import { TransactionStateMachine } from "./transactionStateMachine";
import { payoutsSuccessTotal, txConfirmEnqueuedTotal, txConfirmWaitHistogram } from "../utils/metrics";
import { CircuitOpenError, getSorobanBreaker, resetSorobanBreakerForTest, type CircuitBreaker } from "../utils/circuitBreaker";
import type { Queue } from "bullmq";
import {
  TX_CONFIRM_QUEUE,
  injectTraceContext,
  withBullMqProducerSpan,
  type ConfirmJobData,
} from "../queues/txQueue";
import { setSorobanSpanLedger, withSorobanRpcSpan } from "../utils/sorobanTracing";
import type {
  BuildPayoutResult,
  CreatePayoutRequest,
  SubmitResult,
  TransactionRecord,
} from "../types/payment";
import { createConfiguredSigner, SorobanSubmitter, StellarPayoutBuilder, type PayoutBuilder, type Signer, type Submitter } from "./payoutExecution";

export { toStroops } from "./payoutExecution";

const PUBLIC_KEY_REGEX = /^G[A-Z2-7]{55}$/;
const CONTRACT_ID_REGEX = /^C[A-Z2-7]{55}$/;
const IDEMPOTENCY_REGEX = /^[a-zA-Z0-9:_-]{8,128}$/;
const AMOUNT_REGEX = /^\d+(\.\d{0,7})?$/;

const PayoutBreakdownSchema = z.object({
  principal: z.number().finite().nonnegative(),
  yieldAmount: z.number().finite().nonnegative(),
  platformFee: z.number().finite().nonnegative(),
  dust: z.number().finite().nonnegative(),
});

const CreatePayoutRequestSchema = z.object({
  payoutId: z.string().trim().min(1).max(128),
  payoutType: z.enum(["arena", "referral"]).default("arena"),
  referralRewardId: z.string().trim().min(1).max(128).optional(),
  // #1632: the payout contract validates every payout against an arena. When
  // omitted, a payoutId that is itself an arena contract id (the convention
  // getClaimReadiness and the claim inbox already rely on) is used.
  arenaId: z
    .string()
    .trim()
    .regex(CONTRACT_ID_REGEX, "Invalid arena contract id")
    .optional(),
  destinationAccount: z
    .string()
    .trim()
    .regex(PUBLIC_KEY_REGEX, "Invalid Stellar destination account"),
  amount: z
    .string()
    .trim()
    .regex(AMOUNT_REGEX, "Amount must be a decimal with up to 7 digits"),
  asset: z.enum(["XLM", "USDC"]),
  idempotencyKey: z
    .string()
    .trim()
    .regex(IDEMPOTENCY_REGEX, "Invalid idempotency key format"),
  // #1407: optional settlement breakdown, populated when the caller (e.g. an
  // operator submitting a round-settlement payout computed via
  // roundService.computePayouts) has one. Persisted verbatim — this service
  // does not recompute or validate it against `amount` beyond basic shape,
  // since that game-economics logic belongs to whoever produced it.
  breakdown: PayoutBreakdownSchema.optional(),
}).transform((request, ctx) => {
  if (request.payoutType === "referral") {
    if (!request.referralRewardId || request.arenaId) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["referralRewardId"], message: "A referral reward id is required and arenaId must be omitted" });
      return z.NEVER;
    }
    if (request.payoutId !== `referral:${request.referralRewardId}`) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["payoutId"], message: "Referral payout id must be bound to the reward id" });
      return z.NEVER;
    }
    return request;
  }
  if (request.referralRewardId) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["referralRewardId"], message: "Referral reward id is only valid for a referral payout" });
    return z.NEVER;
  }
  const arenaId =
    request.arenaId ?? (CONTRACT_ID_REGEX.test(request.payoutId) ? request.payoutId : undefined);
  if (!arenaId) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["arenaId"],
      message: "arenaId is required unless payoutId is the arena contract id",
    });
    return z.NEVER;
  }
  return { ...request, arenaId };
});

function generateRecordId(): string {
  if (globalThis.crypto?.randomUUID) {
    return globalThis.crypto.randomUUID();
  }
  return `tx_${Date.now()}_${Math.random().toString(16).slice(2, 10)}`;
}

function deriveResponseMode(status: TransactionRecord["status"]): BuildPayoutResult["mode"] {
  return status === "queued" ? "queued" : "build_only";
}

export interface PaymentServiceOptions {
  config?: PaymentConfig;
  rpcServer?: any;
  circuitBreaker?: CircuitBreaker;
  /**
   * BullMQ queue for persistent confirmation jobs (#1602). When provided,
   * `submitQueuedTransaction` enqueues a `tx-confirm` job with a deterministic
   * `jobId` equal to `transactionId` so duplicate enqueues are idempotent.
   */
  txQueue?: Queue<ConfirmJobData>;
  signer?: Signer;
  payoutBuilder?: PayoutBuilder;
  submitter?: Submitter;
  arenaReader?: Pick<ArenaReader, "readGameState">;
}

/**
 * Raised when a second payout is attempted for a payout id that already has a
 * transaction, under a different idempotency key (#1353).
 */
export class PayoutConflictError extends Error {
  readonly status = 409;
  readonly code = "PAYOUT_ALREADY_EXISTS";

  constructor(
    readonly payoutId: string,
    readonly existingIdempotencyKey: string,
  ) {
    super(
      `A payout transaction already exists for payoutId ${payoutId}. ` +
        "Re-send the original idempotency key to retrieve it rather than creating a second payout.",
    );
    this.name = "PayoutConflictError";
  }
}

export class PayoutOrchestrator {
  private readonly config: PaymentConfig;
  private readonly rpcServer: any;
  private readonly breaker: CircuitBreaker;
  private readonly txQueue: Queue<ConfirmJobData> | undefined;
  private readonly signer: Signer;
  private readonly payoutBuilder: PayoutBuilder;
  private readonly submitter: Submitter;
  private readonly arenaReader: Pick<ArenaReader, "readGameState">;

  private readonly machine: TransactionStateMachine;

  constructor(
    private readonly transactions: TransactionRepository,
    options: PaymentServiceOptions = {}
  ) {
    this.machine = new TransactionStateMachine(transactions);
    this.config = options.config ?? getPaymentConfig();
    this.rpcServer = options.rpcServer ?? new Server(this.config.sorobanRpcUrl);
    this.breaker = options.circuitBreaker ?? getSorobanBreaker();
    this.txQueue = options.txQueue;
    this.signer = options.signer ?? createConfiguredSigner(this.config);
    this.payoutBuilder = options.payoutBuilder ?? new StellarPayoutBuilder(this.config, this.rpcServer, this.breaker);
    this.submitter = options.submitter ?? new SorobanSubmitter(this.rpcServer, this.breaker);
    this.arenaReader = options.arenaReader ?? getChainReaders().arena;
  }

  async getClaimReadiness(arenaId: string): Promise<{ version: 1; arenaId: string; ready: boolean; chainState: string; payoutStatus: string | null; reason: string }> {
    const startedAt = Date.now();
    if (!/^C[A-Z2-7]{55}$/ .test(arenaId)) throw new Error("Invalid arena contract id");
    try {
      const [chainStateResult, records] = await Promise.all([this.arenaReader.readGameState(arenaId), this.transactions.listByStatus(["built", "queued", "awaiting_signature", "submitted", "confirmed", "failed", "dead"], 1000)]);
      // #1519: an unavailable read must not be reported as "not finished" and
      // thereby tell the caller the claim is simply not ready yet. Throwing
      // lets the catch below log it as a failure so the caller retries.
      const chainState = requireReadValue(chainStateResult);
      const payout = records.filter((record) => record.payoutId === arenaId).sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())[0];
      const payoutBlocksClaim = payout?.status === "submitted" || payout?.status === "confirmed";
      const ready = chainState === "Finished" && !payoutBlocksClaim;
      const reason = chainState !== "Finished" ? "contract_not_finished" : payoutBlocksClaim ? "payout_already_in_progress_or_complete" : "ready";
      console.info(JSON.stringify({ event: "claim_readiness_success", arenaId, ready, latencyMs: Date.now() - startedAt }));
      return { version: 1, arenaId, ready, chainState, payoutStatus: payout?.status ?? null, reason };
    } catch (error) {
      console.error(JSON.stringify({ event: "claim_readiness_failure", arenaId, latencyMs: Date.now() - startedAt, error: error instanceof Error ? error.message : "unknown" }));
      throw error;
    }
  }

  getSorobanBreakerStats() {
    return this.breaker.getStats();
  }

  async createPayoutTransaction(input: unknown, ownerId?: string | null): Promise<BuildPayoutResult> {
    const request = CreatePayoutRequestSchema.parse(input) as CreatePayoutRequest;

    const existing = await this.transactions.findByIdempotencyKey(request.idempotencyKey);
    if (existing) {
      return {
        mode: deriveResponseMode(existing.status),
        transaction: existing,
        unsignedXdr: existing.unsignedXdr,
      };
    }

    // De-duplicating on the caller-supplied idempotency key alone was not enough
    // (#1353). A retry after an ambiguous timeout typically generates a *fresh*
    // key, which sailed past the check above, reserved its own nonce and built a
    // second, independently-submittable transaction for the same prize — a real
    // double payment. The payout id is the business identity of the payout, so
    // it is what uniqueness must be enforced on.
    //
    // The database now also carries a unique constraint on payout_id; this check
    // exists so the caller gets a clear conflict instead of a driver error, and
    // so the nonce below is never burned on a duplicate.
    const duplicate = await this.transactions.findByPayoutId(request.payoutId);
    if (duplicate) {
      throw new PayoutConflictError(request.payoutId, duplicate.idempotencyKey);
    }

    const nonce = await this.transactions.reserveNextNonce(this.config.sourceAccount);
    const { preparedTransaction, amountStroops } = await this.payoutBuilder.build(request);

    const unsignedXdr = preparedTransaction.toXDR();
    const now = new Date();

    let status: TransactionRecord["status"] = "built";
    let signedXdr: string | null = null;

    if (this.config.liveExecution) {
      if (this.config.signWithHotKey) signedXdr = await this.signer.sign(unsignedXdr);
      status = signedXdr ? "queued" : "awaiting_signature";
    }

    const transaction: TransactionRecord = {
      id: generateRecordId(),
      payoutId: request.payoutId,
      arenaId: request.arenaId ?? null,
      idempotencyKey: request.idempotencyKey,
      sourceAccount: this.config.sourceAccount,
      destinationAccount: request.destinationAccount,
      asset: request.asset,
      amountStroops,
      nonce,
      status,
      unsignedXdr,
      signedXdr,
      txHash: null,
      errorMessage: null,
      attempts: 0,
      createdAt: now,
      updatedAt: now,
      confirmedAt: null,
      ownerId: ownerId ?? null,
      principal: request.breakdown?.principal ?? null,
      yieldAmount: request.breakdown?.yieldAmount ?? null,
      platformFee: request.breakdown?.platformFee ?? null,
      dust: request.breakdown?.dust ?? null,
    };

    await this.transactions.insert(transaction);

    return {
      mode: deriveResponseMode(status),
      transaction,
      unsignedXdr,
    };
  }

  async queueSignedTransaction(transactionId: string, signedXdr: string): Promise<TransactionRecord> {
    const transaction = await this.requireTransaction(transactionId);

    if (transaction.status !== "awaiting_signature" && transaction.status !== "built") {
      throw new Error(`Transaction ${transactionId} is not waiting for signature`);
    }

    // Audit the signed XDR before queuing (#667): a compromised external signer
    // could return a validly-signed transaction that redirects the payout.
    this.assertSignedTransactionMatches(signedXdr, transaction);

    return this.machine.transition(transactionId, {
      signedXdr,
      status: "queued",
      errorMessage: null,
      updatedAt: new Date(),
    });
  }

  async submitQueuedTransaction(transactionId: string): Promise<SubmitResult> {
    const transaction = await this.requireTransaction(transactionId);

    if (transaction.status !== "queued") {
      return { transaction, submitted: false };
    }

    if (!this.config.liveExecution) {
      return { transaction, submitted: false };
    }

    if (!transaction.signedXdr) {
      const failed = await this.machine.transition(transaction.id, {
        status: "failed",
        errorMessage: "Missing signed XDR for queued transaction",
        updatedAt: new Date(),
      });
      return { transaction: failed, submitted: false };
    }

    if (transaction.attempts >= this.config.maxAttempts) {
      const failed = await this.machine.transition(transaction.id, {
        status: "failed",
        errorMessage: `Max submit attempts reached (${this.config.maxAttempts})`,
        updatedAt: new Date(),
      });
      return { transaction: failed, submitted: false };
    }

    const attempts = transaction.attempts + 1;

    try {
      const signedTransaction = TransactionBuilder.fromXDR(
        transaction.signedXdr,
        this.config.networkPassphrase
      );

      let sendResult: Awaited<ReturnType<typeof this.rpcServer.sendTransaction>>;
      try {
        sendResult = await withSorobanRpcSpan(
          { method: "sendTransaction", contractId: this.config.payoutContractId, fn: "payout" },
          async (span) => {
            const res = await this.submitter.submit(signedTransaction);
            if ("latestLedger" in res) {
              setSorobanSpanLedger(span, res.latestLedger);
            }
            return res;
          },
        );
      } catch (err) {
        if (err instanceof CircuitOpenError) {
          return { transaction, submitted: false };
        }
        throw err;
      }

      if (sendResult.status === "ERROR") {
        const failed = await this.machine.transition(transaction.id, {
          attempts,
          status: "failed",
          txHash: sendResult.hash,
          errorMessage: "Soroban rejected transaction during submission",
          updatedAt: new Date(),
        });
        return { transaction: failed, submitted: false };
      }

      if (sendResult.status === "TRY_AGAIN_LATER") {
        const queued = await this.machine.transition(transaction.id, {
          attempts,
          errorMessage: "Soroban requested retry later",
          updatedAt: new Date(),
        });
        return { transaction: queued, submitted: false };
      }

      const submitted = await this.machine.transition(transaction.id, {
        attempts,
        status: "submitted",
        txHash: sendResult.hash,
        errorMessage: null,
        updatedAt: new Date(),
      });

      // Enqueue a confirmation job onto the BullMQ queue (#1602). The jobId is
      // the transactionId so duplicate enqueues (e.g. a retry that finds the
      // transaction already submitted) are silently deduped by BullMQ.
      if (this.txQueue) {
        const enqueuedAt = Date.now();
        await withBullMqProducerSpan(
          TX_CONFIRM_QUEUE,
          "confirm",
          transaction.id,
          () =>
            this.txQueue!.add(
              "confirm",
              injectTraceContext({ transactionId: transaction.id }),
              { jobId: transaction.id },
            ),
        );
        txConfirmEnqueuedTotal.inc();
        txConfirmWaitHistogram.observe((Date.now() - enqueuedAt) / 1000);
      }

      return { transaction: submitted, submitted: true };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unknown submission failure";
      const failed = await this.machine.transition(transaction.id, {
        attempts,
        status: "failed",
        errorMessage: message,
        updatedAt: new Date(),
      });
      return { transaction: failed, submitted: false };
    }
  }

  async confirmSubmittedTransaction(transactionId: string): Promise<TransactionRecord> {
    const transaction = await this.requireTransaction(transactionId);

    if (transaction.status !== "submitted" || !transaction.txHash) {
      return transaction;
    }

    let onChain: Awaited<ReturnType<typeof this.rpcServer.getTransaction>>;
    try {
      onChain = await withSorobanRpcSpan(
        { method: "getTransaction", contractId: this.config.payoutContractId, fn: "confirm" },
        async (span) => {
          const res = await this.breaker.fire(() =>
            this.rpcServer.getTransaction(transaction.txHash)
          );
          if ("ledger" in res) {
            setSorobanSpanLedger(span, res.ledger);
          }
          return res;
        },
      );
    } catch (err) {
      if (err instanceof CircuitOpenError) {
        return transaction;
      }
      throw err;
    }

    if (onChain.status === Api.GetTransactionStatus.SUCCESS) {
      payoutsSuccessTotal.inc({ asset: transaction.asset });
      return this.machine.transition(transaction.id, {
        status: "confirmed",
        confirmedAt: new Date(),
        updatedAt: new Date(),
        errorMessage: null,
      });
    }

    if (onChain.status === Api.GetTransactionStatus.FAILED) {
      return this.machine.transition(transaction.id, {
        status: "failed",
        errorMessage: "Transaction failed on-chain",
        updatedAt: new Date(),
      });
    }

    return transaction;
  }

  /**
   * Verify that a signed payout transaction matches the stored payout record
   * and this service's configuration before it is queued for submission (#667).
   *
   * Rejects if the source account, invoked contract, called method, payout
   * destination, or amount differ from what was authorised. Without this, a
   * compromised KMS signer could return a validly-signed XDR redirecting funds.
   */
  private assertSignedTransactionMatches(
    signedXdr: string,
    transaction: TransactionRecord
  ): void {
    let parsed: ReturnType<typeof TransactionBuilder.fromXDR>;
    try {
      parsed = TransactionBuilder.fromXDR(signedXdr, this.config.networkPassphrase);
    } catch {
      throw new Error("Signed XDR could not be parsed");
    }

    // Fee-bump wrappers are not expected for payouts.
    if (!(parsed instanceof Transaction)) {
      throw new Error("Signed transaction must not be a fee-bump transaction");
    }
    const tx = parsed;

    if (tx.source !== this.config.sourceAccount) {
      throw new Error("Signed transaction source account does not match the payout source");
    }
    if (tx.operations.length !== 1) {
      throw new Error("Signed transaction must contain exactly one operation");
    }

    const op = tx.operations[0] as { type: string; func?: xdr.HostFunction };
    if (op.type !== "invokeHostFunction" || !op.func) {
      throw new Error("Signed transaction operation is not a contract invocation");
    }
    if (op.func.switch().name !== "hostFunctionTypeInvokeContract") {
      throw new Error("Signed transaction does not invoke a contract");
    }

    const invoke = op.func.invokeContract();
    const contractId = Address.fromScAddress(invoke.contractAddress()).toString();
    if (contractId !== this.config.payoutContractId) {
      throw new Error("Signed transaction targets an unexpected contract");
    }
    if (invoke.functionName().toString() !== this.config.payoutMethodName) {
      throw new Error("Signed transaction calls an unexpected contract method");
    }

    const args = invoke.args();
    if (args.length !== 3) {
      throw new Error("Signed transaction must have exactly 3 contract arguments");
    }

    // distribute_winnings(arena: Address, winner: Address, amount: i128) (#1632).
    // The contract checks the winner and amount against this arena, so the
    // arena itself must be the one the record was created for.
    if (!transaction.arenaId) {
      throw new Error("Payout record predates arena-validated payouts and cannot be signed");
    }
    const arena = Address.fromScVal(args[0]!).toString();
    if (arena !== transaction.arenaId) {
      throw new Error("Signed transaction arena does not match the payout record");
    }
    const destination = Address.fromScVal(args[1]!).toString();
    if (destination !== transaction.destinationAccount) {
      throw new Error("Signed transaction destination does not match the payout record");
    }
    const amount = String(scValToNative(args[2]!));
    if (amount !== transaction.amountStroops) {
      throw new Error("Signed transaction amount does not match the payout record");
    }
  }

  /**
   * Tears down shared async resources held by this service instance.
   * Must be called in `afterAll` / `afterEach` hooks in tests to prevent
   * Jest from reporting open async handles (#1194).
   */
  destroy(): void {
    resetSorobanBreakerForTest();
  }

  private async requireTransaction(transactionId: string): Promise<TransactionRecord> {
    const transaction = await this.transactions.findById(transactionId);
    if (!transaction) {
      throw new Error(`Transaction ${transactionId} not found`);
    }
    return transaction;
  }

}

/** Backwards-compatible service name used by controllers and application wiring. */
export class PaymentService extends PayoutOrchestrator {}

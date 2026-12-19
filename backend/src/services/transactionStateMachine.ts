import { Transaction, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import type { TransactionRepository } from "../repositories/transactionRepository";
import { TransactionState } from "../domain/transactionState";
import { logger } from "../utils/logger";
import {
  getBackendRpcPool,
  type TransactionHistoryClient,
} from "./rpcPool";

type TransactionPatch = Parameters<TransactionRepository["update"]>[1];
type TransactionRecord = Awaited<ReturnType<TransactionRepository["update"]>>;

export interface ChainTransactionStatusResponse {
  status: "SUCCESS" | "FAILED" | "NOT_FOUND" | string;
  ledger?: number;
  latestLedger?: number;
  oldestLedger?: number;
  resultXdr?: unknown;
  resultMetaXdr?: unknown;
  errorMessage?: string;
}

export interface TransactionChainClient {
  getTransaction(hash: string): Promise<ChainTransactionStatusResponse>;
}

/**
 * On-chain idempotency check against the payout contract's `payout_id`
 * registry (#1968). Prevents rebuilding/resubmitting a payout that has already
 * settled on-chain.
 */
export interface PayoutIdempotencyChecker {
  isPayoutSettled(payoutId: string): Promise<boolean>;
}

export interface ResubmissionCheckResult {
  eligible: boolean;
  reason:
    | "safe_to_rebuild"
    | "already_settled_on_chain"
    | "not_found"
    | "not_eligible_state"
    | "idempotency_checker_unavailable";
  status: TransactionState;
}

export interface TransactionStateMachineOptions {
  /**
   * Injected Soroban chain client. Defaults lazily to `getBackendRpcPool()` so
   * production traffic flows through the backend RPC pool with failover.
   */
  chainClient?: TransactionChainClient;
  /**
   * Optional Horizon/history fallback used when Soroban RPC returns NOT_FOUND
   * for a transaction older than RPC's ledger retention window.
   */
  historyClient?: TransactionHistoryClient;
  /**
   * Optional payout contract `payout_id` idempotency checker used before
   * rebuilding/resubmitting a failed or expired payout.
   */
  payoutIdempotencyChecker?: PayoutIdempotencyChecker;
  /** Network passphrase used when decoding transaction XDR timeBounds. */
  networkPassphrase?: string;
  /** Fallback validity window when the transaction has no explicit maxTime/maxLedger. */
  defaultValidityWindowMs?: number;
  /** Age threshold beyond which NOT_FOUND triggers Horizon/history fallback. */
  rpcRetentionWindowMs?: number;
  /** Clock provider for deterministic tests. */
  now?: () => Date;
}

const DEFAULT_VALIDITY_WINDOW_MS = 5 * 60 * 1000; // 5 minutes
const DEFAULT_RPC_RETENTION_WINDOW_MS = 24 * 60 * 60 * 1000; // 24 hours
const DEFAULT_TESTNET_PASSPHRASE = "Test SDF Network ; September 2015";

function serializeXdrField(value: unknown): string | null {
  if (typeof value === "string") {
    return value.length > 0 ? value : null;
  }
  if (
    value !== null &&
    typeof value === "object" &&
    "toXDR" in value &&
    typeof (value as { toXDR: (enc?: string) => unknown }).toXDR === "function"
  ) {
    try {
      const encoded = (value as { toXDR: (enc?: string) => unknown }).toXDR("base64");
      return typeof encoded === "string" && encoded.length > 0 ? encoded : null;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Decode a human-readable contract or transaction failure reason from a
 * Soroban `getTransaction` FAILED response.
 */
export function decodeOnChainFailure(response: ChainTransactionStatusResponse): string {
  if (typeof response.errorMessage === "string" && response.errorMessage.trim().length > 0) {
    return response.errorMessage.trim();
  }

  const resultXdrBase64 = serializeXdrField(response.resultXdr);
  if (resultXdrBase64) {
    try {
      const txResult = xdr.TransactionResult.fromXDR(resultXdrBase64, "base64");
      const outerResult = txResult.result();
      const outerCode = outerResult.switch().name;

      if (outerCode === "txFailed") {
        const opResults = outerResult.results();
        const opErrors: string[] = [];
        for (const opResult of opResults) {
          const opSwitch = opResult.switch().name;
          if (opSwitch === "opInner") {
            const tr = opResult.tr();
            const trSwitch = tr.switch().name;
            if (trSwitch === "invokeHostFunction") {
              const invokeRes = tr.invokeHostFunctionResult();
              const invokeCode = invokeRes.switch().name;
              if (invokeCode !== "invokeHostFunctionSuccess") {
                opErrors.push(`invokeHostFunction:${invokeCode}`);
              }
            } else {
              opErrors.push(trSwitch);
            }
          } else {
            opErrors.push(opSwitch);
          }
        }
        if (opErrors.length > 0) {
          return `Transaction failed on-chain (${outerCode}: ${opErrors.join(", ")})`;
        }
      }
      return `Transaction failed on-chain (${outerCode})`;
    } catch {
      // Fall through to generic message when resultXdr is not standard TransactionResult XDR
    }
  }

  return "Transaction failed on-chain";
}

function extractMaxTimeUnixFromXdr(
  xdrString: string | null | undefined,
  networkPassphrase: string,
): number | null {
  if (!xdrString || xdrString.trim().length === 0) return null;
  try {
    const parsed = TransactionBuilder.fromXDR(xdrString, networkPassphrase);
    if (parsed instanceof Transaction && parsed.timeBounds?.maxTime) {
      const maxTime = Number(parsed.timeBounds.maxTime);
      if (Number.isFinite(maxTime) && maxTime > 0) {
        return maxTime;
      }
    }
  } catch {
    // Ignore unparseable/mock XDR and fall back to metadata/window bounds
  }
  return null;
}

export class TransactionStateMachine {
  private readonly injectedChainClient?: TransactionChainClient;
  private readonly historyClient?: TransactionHistoryClient;
  private readonly payoutIdempotencyChecker?: PayoutIdempotencyChecker;
  private readonly networkPassphrase: string;
  private readonly defaultValidityWindowMs: number;
  private readonly rpcRetentionWindowMs: number;
  private readonly now: () => Date;

  constructor(
    private transactions: TransactionRepository,
    options: TransactionStateMachineOptions = {},
  ) {
    this.injectedChainClient = options.chainClient;
    this.historyClient = options.historyClient;
    this.payoutIdempotencyChecker = options.payoutIdempotencyChecker;
    this.networkPassphrase = options.networkPassphrase ?? DEFAULT_TESTNET_PASSPHRASE;
    this.defaultValidityWindowMs = options.defaultValidityWindowMs ?? DEFAULT_VALIDITY_WINDOW_MS;
    this.rpcRetentionWindowMs = options.rpcRetentionWindowMs ?? DEFAULT_RPC_RETENTION_WINDOW_MS;
    this.now = options.now ?? (() => new Date());
  }

  private getChainClient(): TransactionChainClient {
    return this.injectedChainClient ?? getBackendRpcPool();
  }

  /**
   * Single writer for payout status changes (#1943). Every payout transition
   * goes through here so the transition rules live in one place.
   */
  transition(
    transactionId: string,
    patch: TransactionPatch,
  ): Promise<TransactionRecord> {
    return this.transactions.update(transactionId, {
      ...patch,
      updatedAt: patch.updatedAt ?? this.now(),
    });
  }

  private async applyTerminalRpcStatus(
    transactionId: string,
    response: ChainTransactionStatusResponse,
  ): Promise<TransactionState | null> {
    const now = this.now();
    const confirmedLedger = typeof response.ledger === "number" ? response.ledger : null;
    const resultMetaXdr = serializeXdrField(response.resultMetaXdr);

    if (response.status === "SUCCESS") {
      await this.transition(transactionId, {
        status: TransactionState.CONFIRMED,
        confirmedAt: now,
        confirmedLedger,
        resultMetaXdr,
        errorMessage: null,
        resubmissionEligible: false,
        updatedAt: now,
      });
      logger.info(
        { transactionId, confirmedLedger, newStatus: TransactionState.CONFIRMED },
        "Transaction confirmed on-chain via Soroban RPC",
      );
      return TransactionState.CONFIRMED;
    }

    if (response.status === "FAILED") {
      const errorMessage = decodeOnChainFailure(response);
      await this.transition(transactionId, {
        status: TransactionState.FAILED,
        confirmedLedger,
        resultMetaXdr,
        errorMessage,
        resubmissionEligible: false,
        updatedAt: now,
      });
      logger.warn(
        { transactionId, confirmedLedger, errorMessage, newStatus: TransactionState.FAILED },
        "Transaction failed on-chain via Soroban RPC",
      );
      return TransactionState.FAILED;
    }

    return null;
  }

  private isExpired(
    tx: TransactionRecord,
    rpcResponse: ChainTransactionStatusResponse,
    now: Date,
  ): boolean {
    if (
      typeof tx.maxLedger === "number" &&
      typeof rpcResponse.latestLedger === "number" &&
      rpcResponse.latestLedger > tx.maxLedger
    ) {
      return true;
    }

    const nowUnix = Math.floor(now.getTime() / 1000);
    const explicitMaxTime =
      typeof tx.maxTimeUnix === "number" && tx.maxTimeUnix > 0
        ? tx.maxTimeUnix
        : extractMaxTimeUnixFromXdr(
            tx.signedXdr ?? tx.unsignedXdr,
            this.networkPassphrase,
          );

    if (explicitMaxTime !== null) {
      return nowUnix > explicitMaxTime;
    }

    const submittedAtMs = tx.updatedAt?.getTime() ?? tx.createdAt.getTime();
    return now.getTime() - submittedAtMs > this.defaultValidityWindowMs;
  }

  private shouldCheckHistoryFallback(
    tx: TransactionRecord,
    rpcResponse: ChainTransactionStatusResponse,
    now: Date,
    expired: boolean,
  ): boolean {
    if (!this.historyClient) return false;
    if (expired) return true;
    if (
      typeof rpcResponse.oldestLedger === "number" &&
      typeof tx.maxLedger === "number" &&
      rpcResponse.oldestLedger > tx.maxLedger
    ) {
      return true;
    }
    const ageMs = now.getTime() - tx.createdAt.getTime();
    return ageMs >= this.rpcRetentionWindowMs;
  }

  async confirmSubmitted(transactionId: string): Promise<TransactionState> {
    const tx = await this.transactions.findById(transactionId);
    if (!tx) {
      logger.warn({ transactionId }, "Transaction not found for confirmation");
      return TransactionState.UNKNOWN;
    }

    if (tx.status !== TransactionState.SUBMITTED) {
      return tx.status as TransactionState;
    }

    const txHash = tx.txHash?.trim();
    if (!txHash) {
      const now = this.now();
      await this.transition(transactionId, {
        status: TransactionState.FAILED,
        errorMessage: "Submitted transaction is missing txHash",
        resubmissionEligible: true,
        updatedAt: now,
      });
      logger.warn(
        { transactionId },
        "Submitted transaction is missing txHash; marked FAILED and eligible for resubmission",
      );
      return TransactionState.FAILED;
    }

    const rpcResponse = await this.getChainClient().getTransaction(txHash);
    const terminal = await this.applyTerminalRpcStatus(transactionId, rpcResponse);
    if (terminal !== null) {
      return terminal;
    }

    const now = this.now();
    const expired = this.isExpired(tx, rpcResponse, now);

    // Edge case (#1968): Soroban RPC retention window may be shorter than the
    // reconciler delay. Before marking NOT_FOUND as failed/expired, check
    // Horizon/history if configured so an already-settled payout is never
    // mistakenly resubmitted.
    if (this.shouldCheckHistoryFallback(tx, rpcResponse, now, expired) && this.historyClient) {
      const historyResponse = await this.historyClient.getTransaction(txHash);
      const historyTerminal = await this.applyTerminalRpcStatus(transactionId, historyResponse);
      if (historyTerminal !== null) {
        return historyTerminal;
      }
    }

    if (!expired) {
      logger.info(
        { transactionId, txHash, status: rpcResponse.status },
        "Transaction not yet found on-chain within validity window; keeping SUBMITTED",
      );
      return TransactionState.SUBMITTED;
    }

    await this.transition(transactionId, {
      status: TransactionState.FAILED,
      errorMessage: "Transaction expired: NOT_FOUND after validity bounds",
      resubmissionEligible: true,
      updatedAt: now,
    });
    logger.warn(
      { transactionId, txHash, latestLedger: rpcResponse.latestLedger },
      "Transaction NOT_FOUND after validity bounds; marked FAILED and eligible for resubmission",
    );
    return TransactionState.FAILED;
  }

  /**
   * Verify that an expired/failed transaction can be safely rebuilt and
   * resubmitted by checking the payout contract's `payout_id` idempotency
   * registry first (#1968).
   */
  async prepareSafeResubmission(transactionId: string): Promise<ResubmissionCheckResult> {
    const tx = await this.transactions.findById(transactionId);
    if (!tx) {
      return { eligible: false, reason: "not_found", status: TransactionState.UNKNOWN };
    }

    if (tx.status !== TransactionState.FAILED || !tx.resubmissionEligible) {
      return {
        eligible: false,
        reason: "not_eligible_state",
        status: tx.status as TransactionState,
      };
    }

    if (!this.payoutIdempotencyChecker) {
      return {
        eligible: false,
        reason: "idempotency_checker_unavailable",
        status: TransactionState.FAILED,
      };
    }

    const alreadySettled = await this.payoutIdempotencyChecker.isPayoutSettled(tx.payoutId);
    if (alreadySettled) {
      const now = this.now();
      await this.transition(transactionId, {
        status: TransactionState.CONFIRMED,
        confirmedAt: now,
        errorMessage: null,
        resubmissionEligible: false,
        updatedAt: now,
      });
      logger.warn(
        { transactionId, payoutId: tx.payoutId },
        "Blocked resubmission because payout_id is already settled on-chain; reconciled to CONFIRMED",
      );
      return {
        eligible: false,
        reason: "already_settled_on_chain",
        status: TransactionState.CONFIRMED,
      };
    }

    return {
      eligible: true,
      reason: "safe_to_rebuild",
      status: TransactionState.FAILED,
    };
  }

  async markFailed(transactionId: string, errorMessage: string): Promise<void> {
    await this.transition(transactionId, {
      status: TransactionState.FAILED,
      errorMessage,
      updatedAt: this.now(),
    });
    logger.error({ transactionId, errorMessage }, "Transaction marked as FAILED");
  }

  async markDead(transactionId: string, errorMessage: string): Promise<void> {
    await this.transition(transactionId, {
      status: TransactionState.DEAD,
      errorMessage,
      updatedAt: this.now(),
    });
    logger.error({ transactionId, errorMessage }, "Transaction marked as DEAD after retries exhausted");
  }

  async markUnknown(transactionId: string): Promise<void> {
    await this.transition(transactionId, {
      status: TransactionState.UNKNOWN,
      updatedAt: this.now(),
    });
    logger.warn({ transactionId }, "Transaction status marked as UNKNOWN");
  }
}

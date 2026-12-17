/**
 * Jackpot award payout submitter (#1903).
 *
 * Adapts the award worker's payout requests onto the existing payout pipeline
 * (`PaymentService.createPayoutTransaction` + `submitQueuedTransaction`), so
 * jackpot awards inherit the pipeline's idempotency keys, nonce reservation,
 * hot-key signing, BullMQ confirmation jobs and dead-lettering instead of
 * growing a parallel payment path.
 *
 * The business identity of a jackpot payout is the award: `payoutId` is
 * `jackpot-award:<awardId>` and the idempotency key is the award's stored
 * `idempotencyKey`, so a worker retry after an ambiguous failure resolves to
 * the same transaction instead of a second payment.
 */

import type { PayoutOrchestrator } from "./paymentService";
import type {
  JackpotPayoutRequest,
  JackpotPayoutResult,
  JackpotPayoutSubmitter,
} from "../workers/jackpotAwardWorker";
import type { BuildPayoutResult, SubmitResult } from "../types/payment";
import { logger } from "../utils/logger";

const ARENA_CONTRACT_ID_REGEX = /^C[A-Z2-7]{55}$/;
const PUBLIC_KEY_REGEX = /^G[A-Z2-7]{55}$/;
const ATOMIC_DECIMALS = 7;

/** Render atomic (7-decimal) units as the decimal string the payout API takes. */
export function atomicToDecimalAmount(amountAtomic: bigint): string {
  const negative = amountAtomic < 0n;
  const absolute = negative ? -amountAtomic : amountAtomic;
  const divisor = 10n ** BigInt(ATOMIC_DECIMALS);
  const whole = absolute / divisor;
  const fraction = (absolute % divisor).toString().padStart(ATOMIC_DECIMALS, "0").replace(/0+$/, "");
  const value = `${whole.toString()}${fraction ? `.${fraction}` : ""}`;
  return negative ? `-${value}` : value;
}

/** Map the award worker's request onto the payout pipeline's request shape. */
export function toPayoutRequest(awardId: string, request: JackpotPayoutRequest) {
  const asset = request.asset.toUpperCase() === "USDC" ? ("USDC" as const) : ("XLM" as const);
  const arenaId = ARENA_CONTRACT_ID_REGEX.test(request.arenaId ?? "")
    ? request.arenaId
    : undefined;
  // The payout schema requires an arena binding unless the payoutId itself is
  // an arena contract id; jackpot payouts are not arena-capped payouts, so the
  // arena contract id doubles as the payout identity when one is known.
  const payoutId = arenaId ? arenaId : `jackpot-award:${awardId}`;
  return {
    payoutId,
    ...(arenaId ? { arenaId } : {}),
    destinationAccount: request.destinationAccount,
    amount: atomicToDecimalAmount(request.amountAtomic),
    asset,
    idempotencyKey: request.idempotencyKey,
  };
}

/** Build the production submitter. Signature-compatible with the worker's injected port. */
export function createJackpotPayoutSubmitter(
  paymentService: PayoutOrchestrator,
  ownerId?: string | null,
): JackpotPayoutSubmitter {
  return async (request): Promise<JackpotPayoutResult> => {
    try {
      if (!PUBLIC_KEY_REGEX.test(request.destinationAccount)) {
        // Winner address cannot receive the asset: leave the award pending
        // under a visible reason rather than failing the whole batch.
        return { hash: "", status: "TRY_AGAIN_LATER", reason: "invalid_winner_address" };
      }

      const built: BuildPayoutResult = await paymentService.createPayoutTransaction(
        toPayoutRequest(request.awardId, request),
        ownerId ?? "jackpotAwardWorker",
      );
      if (built.transaction.status === "awaiting_signature") {
        return { hash: "", status: "TRY_AGAIN_LATER", reason: "awaiting_signature" };
      }

      const submitted: SubmitResult = await paymentService.submitQueuedTransaction(
        built.transaction.id,
      );
      const status = submitted.transaction.status;
      if (status === "failed" || status === "dead") {
        return {
          hash: submitted.transaction.txHash ?? "",
          status: "ERROR",
          reason: submitted.transaction.errorMessage ?? "submission_failed",
        };
      }
      // "submitted"/"confirmed": confirmation continues in the payout
      // pipeline's own queue; the award is marked paid with the tx hash now.
      return {
        hash: submitted.transaction.txHash ?? "",
        status: "SUCCESS",
      };
    } catch (error) {
      logger.error(
        { awardId: request.awardId, error },
        "JackpotPayoutSubmitter: payout submission failed",
      );
      return { hash: "", status: "TRY_AGAIN_LATER", reason: "submission_error" };
    }
  };
}

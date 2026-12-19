/**
 * Jackpot award payout worker (#1903).
 *
 * `JackpotService.recordAward` creates awards as `pending` once a settlement
 * has been verified and the (jackpotId, arenaId, winnerId) triple is unique.
 * Nothing else ever paid them. This worker closes that loop: it claims a
 * batch of pending/failed-but-retryable awards, submits each one through the
 * existing payout pipeline with a deterministic idempotency key, and moves the
 * award to `paid` (with its tx hash) or back to `pending`/`failed` with a
 * visible reason the claim inbox and profile render.
 *
 * Honours the payout daily cap: when the cap is exhausted, awards stay pending
 * under `daily_cap_exceeded` and no payout attempt is burned.
 */

import { JackpotAwardStatus, type Jackpot, type JackpotAward } from "@prisma/client";
import { logger, reportErrorToSentry } from "../utils/logger";
import { workerJobsPending, txsConfirmedTotal } from "../utils/metrics";
import { env } from "../config/env";
import { prisma } from "../db/prisma";
import { jackpotService } from "../services/jackpotService";

export interface JackpotPayoutRequest {
  awardId: string;
  idempotencyKey: string;
  destinationAccount: string;
  amountAtomic: bigint;
  asset: string;
  /** Arena contract id when the award's arena is an on-chain contract. */
  arenaId?: string;
}

export interface JackpotPayoutResult {
  hash: string;
  status: "PENDING" | "SUCCESS" | "ERROR" | "TRY_AGAIN_LATER";
  /** Operator-visible reason for a non-successful submission. */
  reason?: string;
}

/** Injected by the composition root: submits through the existing payout
 * pipeline with a deterministic idempotency key. */
export type JackpotPayoutSubmitter = (
  request: JackpotPayoutRequest,
) => Promise<JackpotPayoutResult>;

export interface JackpotAwardWorkerOptions {
  /** Maximum number of awards paid per UTC day (mirrors the payout daily cap). */
  dailyCapAtomic?: bigint;
  /** Total paid so far today; supplied by the payout cap accounting service. */
  usedTodayAtomic?: () => Promise<bigint>;
  maxAttempts?: number;
  batchLimit?: number;
}

export interface JackpotAwardWorkerResult {
  processed: number;
  paid: number;
  failed: number;
  skipped: number;
  insufficientBalance: number;
}

const DEFAULT_MAX_ATTEMPTS = 3;

export class JackpotAwardWorker {
  private isRunning = false;
  private readonly dailyCapAtomic: bigint;
  private readonly maxAttempts: number;
  private readonly batchLimit: number;

  constructor(
    private readonly submitPayout: JackpotPayoutSubmitter,
    private readonly options: JackpotAwardWorkerOptions = {},
  ) {
    this.dailyCapAtomic =
      options.dailyCapAtomic ?? BigInt(env.JACKPOT_DAILY_CAP_ATOMIC ?? "0");
    this.maxAttempts =
      options.maxAttempts ?? Number(env.JACKPOT_MAX_PAYOUT_ATTEMPTS ?? DEFAULT_MAX_ATTEMPTS);
    this.batchLimit = options.batchLimit ?? Number(env.JACKPOT_AWARD_BATCH_LIMIT ?? 25);
  }

  async processBatch(limit = this.batchLimit): Promise<JackpotAwardWorkerResult> {
    const empty: JackpotAwardWorkerResult = {
      processed: 0,
      paid: 0,
      failed: 0,
      skipped: 0,
      insufficientBalance: 0,
    };
    if (this.isRunning) {
      logger.warn("JackpotAwardWorker.processBatch: batch already in progress, skipping");
      return empty;
    }

    this.isRunning = true;
    try {
      const claimed = await jackpotService.claimPendingAwards(limit);
      workerJobsPending.set({ job_type: "jackpot_award" }, claimed.length);

      const usedToday = this.options.usedTodayAtomic
        ? await this.options.usedTodayAtomic()
        : 0n;
      let remaining = this.dailyCapAtomic > 0n ? this.dailyCapAtomic - usedToday : -1n;

      const result: JackpotAwardWorkerResult = { ...empty, processed: claimed.length };

      for (const award of claimed) {
        // Retries exhausted: fail permanently and alert; the award keeps its
        // reason for the profile/claim-inbox rendering.
        if (award.attempts >= this.maxAttempts) {
          await jackpotService.updateAwardStatus(
            award.id,
            JackpotAwardStatus.failed,
            undefined,
            "retries_exhausted",
          );
          result.failed += 1;
          reportErrorToSentry(
            new Error(`Jackpot award ${award.id} exhausted ${this.maxAttempts} payout attempts`),
            { awardId: award.id },
          );
          continue;
        }

        // Do not burn an attempt when the daily cap is exhausted.
        if (remaining === 0n) {
          await jackpotService.updateAwardStatus(
            award.id,
            JackpotAwardStatus.pending,
            undefined,
            "daily_cap_exceeded",
          );
          result.skipped += 1;
          continue;
        }

        if (!award.destinationAccount) {
          await jackpotService.updateAwardStatus(
            award.id,
            JackpotAwardStatus.pending,
            undefined,
            "missing_winner_address",
          );
          result.skipped += 1;
          continue;
        }

        const jackpot = await this.loadJackpot(award);
        // Insufficient funding: remain pending with a visible reason and an
        // operator alert. Never create a negative on-chain obligation.
        if (jackpot && jackpot.balanceAtomic < award.amountAtomic) {
          await jackpotService.updateAwardStatus(
            award.id,
            JackpotAwardStatus.pending,
            undefined,
            "insufficient_balance",
          );
          result.insufficientBalance += 1;
          logger.error(
            { awardId: award.id, jackpotId: award.jackpotId },
            "JackpotAwardWorker: insufficient funded balance — operator action required",
          );
          reportErrorToSentry(
            new Error(`Jackpot award ${award.id} is pending: insufficient funded balance`),
            { awardId: award.id, jackpotId: award.jackpotId },
          );
          continue;
        }

        try {
          const submitted = await this.submitPayout({
            awardId: award.id,
            idempotencyKey: award.idempotencyKey ?? `jackpot-award:${award.id}`,
            destinationAccount: award.destinationAccount,
            amountAtomic: award.amountAtomic,
            asset: jackpot?.stakeToken ?? "XLM",
            arenaId: award.arenaId,
          });

          if (submitted.status === "ERROR" || submitted.status === "TRY_AGAIN_LATER") {
            // Ambiguous or retriable failures return the award to pending so
            // the next batch retries it; hard errors mark it failed.
            const retriable = submitted.status === "TRY_AGAIN_LATER";
            await jackpotService.updateAwardStatus(
              award.id,
              retriable ? JackpotAwardStatus.pending : JackpotAwardStatus.failed,
              submitted.hash || undefined,
              submitted.reason ?? (retriable ? "submission_retry" : "submission_failed"),
            );
            result.failed += retriable ? 0 : 1;
            result.skipped += retriable ? 1 : 0;
            continue;
          }

          await jackpotService.updateAwardStatus(award.id, JackpotAwardStatus.paid, submitted.hash, null);
          result.paid += 1;
          txsConfirmedTotal.inc({ status: "confirmed" });
          if (remaining > 0n) remaining -= award.amountAtomic;
        } catch (error) {
          await jackpotService.updateAwardStatus(
            award.id,
            JackpotAwardStatus.failed,
            undefined,
            "submission_error",
          );
          result.failed += 1;
          logger.error(
            { awardId: award.id, error },
            "JackpotAwardWorker: payout submission failed",
          );
        }
      }

      return result;
    } finally {
      this.isRunning = false;
    }
  }

  /** Resolve the award's jackpot once per award; null keeps a conservative default asset. */
  private async loadJackpot(award: JackpotAward): Promise<Jackpot | null> {
    return prisma.jackpot.findUnique({ where: { id: award.jackpotId } });
  }
}

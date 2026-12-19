import { prisma } from "../db/prisma";
import { JackpotAwardStatus, type Jackpot, type JackpotAward } from "@prisma/client";
import { logger } from "../utils/logger";

export interface RecordAwardOptions {
  /** Stable key used by the payout worker; defaults to a deterministic value. */
  idempotencyKey?: string;
  /** Destination Stellar account recorded when the settlement was verified. */
  destinationAccount?: string;
  /** Settlement verification MUST have happened before an award can be created. */
  verifiedSettlement?: boolean;
  sourceTxHash?: string;
}

/**
 * Thrown when an award is requested before the arena settlement has been
 * verified.  Awards must never be created from an unconfirmed result.
 */
export class SettlementNotVerifiedError extends Error {
  readonly code = "SETTLEMENT_NOT_VERIFIED";
  constructor(awardKey: string) {
    super(`Jackpot award ${awardKey} requires a verified settlement`);
    this.name = "SettlementNotVerifiedError";
  }
}

/** Reads the funded on-chain jackpot balance. Injected by the caller so the
 * backend can reconcile its ledger balance with the contract account. */
export type JackpotBalanceReader = (stakeToken: string) => Promise<bigint>;

export interface JackpotFundingAdapter {
  readOnChainBalance(stakeToken: string): Promise<bigint>;
  fund(stakeToken: string, amountAtomic: bigint, idempotencyKey: string): Promise<string>;
}

export class JackpotService {
  private fundingAdapter: JackpotFundingAdapter | undefined;

  /** Adapters are installed by the server composition root; the database
   * balance remains the source of truth until an adapter is configured. */
  setFundingAdapter(adapter: JackpotFundingAdapter): void {
    this.fundingAdapter = adapter;
  }

  async getJackpotByToken(stakeToken: string): Promise<Jackpot | null> {
    return prisma.jackpot.findUnique({
      where: { stakeToken },
    });
  }

  async createOrGetJackpot(
    stakeToken: string,
    shareBps: number = 500,
  ): Promise<Jackpot> {
    return prisma.jackpot.upsert({
      where: { stakeToken },
      update: {},
      create: {
        stakeToken,
        shareBps,
        awardRule: "PERFECT_STREAK",
        balanceAtomic: 0n,
      },
    });
  }

  async updateJackpotBalance(
    jackpotId: string,
    amountAtomic: bigint,
    increment: boolean = true,
  ): Promise<Jackpot> {
    // Keep large amounts as bigint; Number() silently loses precision above 2^53.
    const operation = increment
      ? { increment: amountAtomic }
      : { decrement: amountAtomic > 0n ? amountAtomic : -amountAtomic };
    return prisma.jackpot.update({
      where: { id: jackpotId },
      data: { balanceAtomic: operation },
    });
  }

  /**
   * Record a jackpot award. Idempotent per (jackpotId, arenaId, winnerId):
   * a repeated call returns the original award and never double-deducts the
   * balance.  Balance deduction and award creation happen in one transaction.
   */
  async recordAward(
    jackpotId: string,
    arenaId: string,
    winnerId: string,
    amountAtomic: bigint,
    awardReason: string,
    options: RecordAwardOptions = {},
  ): Promise<JackpotAward> {
    const awardKey = `${jackpotId}:${arenaId}:${winnerId}`;
    if (options.verifiedSettlement !== true) {
      throw new SettlementNotVerifiedError(awardKey);
    }
    if (amountAtomic <= 0n) throw new Error("Jackpot award amount must be positive");

    const idempotencyKey =
      options.idempotencyKey ?? `jackpot-award:${jackpotId}:${arenaId}:${winnerId}`;

    return prisma.$transaction(async (tx) => {
      // Could be a duplicate delivery from the settlement listener. Return it
      // without touching the balance again.
      const existing = await tx.jackpotAward.findUnique({
        where: { jackpotId_arenaId_winnerId: { jackpotId, arenaId, winnerId } },
      });
      if (existing) return existing;

      const jackpot = await tx.jackpot.findUnique({ where: { id: jackpotId } });
      if (!jackpot) throw new Error(`Jackpot ${jackpotId} not found`);
      if (jackpot.balanceAtomic < amountAtomic) {
        // Insufficient funding: no award and no negative balance. The caller
        // keeps the award pending for the worker/operator alert.
        return tx.jackpotAward.create({
          data: {
            jackpotId,
            arenaId,
            winnerId,
            amountAtomic,
            awardReason,
            status: JackpotAwardStatus.pending,
            idempotencyKey,
            destinationAccount: options.destinationAccount,
            sourceTxHash: options.sourceTxHash,
            failureReason: "insufficient_balance",
          },
        });
      }

      await tx.jackpot.update({
        where: { id: jackpotId },
        data: { balanceAtomic: { decrement: amountAtomic } },
      });
      return tx.jackpotAward.create({
        data: {
          jackpotId,
          arenaId,
          winnerId,
          amountAtomic,
          awardReason,
          status: JackpotAwardStatus.pending,
          idempotencyKey,
          destinationAccount: options.destinationAccount,
          sourceTxHash: options.sourceTxHash,
        },
      });
    });
  }

  /** Atomically claim a batch of awards for payout (first-wins policy). */
  async claimPendingAwards(limit: number): Promise<JackpotAward[]> {
    return prisma.$transaction(async (tx) => {
      // Claim both pending awards and failed ones that still have attempts
      // left (#1903: retry after a failed tx is part of the payout loop).
      const pending = await tx.jackpotAward.findMany({
        where: { status: { in: [JackpotAwardStatus.pending, JackpotAwardStatus.failed] } },
        orderBy: { createdAt: "asc" },
        take: limit,
      });
      const claimed: JackpotAward[] = [];
      for (const award of pending) {
        const updated = await tx.jackpotAward.updateMany({
          where: { id: award.id, status: award.status },
          data: { status: JackpotAwardStatus.processing, failureReason: null },
        });
        if (updated.count === 1) claimed.push(award);
      }
      return claimed;
    });
  }

  async listPendingAwards(limit = 50): Promise<JackpotAward[]> {
    return prisma.jackpotAward.findMany({
      where: { status: { in: [JackpotAwardStatus.pending, JackpotAwardStatus.failed] } },
      orderBy: { createdAt: "asc" },
      take: limit,
    });
  }

  async getJackpotHistory(
    stakeToken: string,
    limit: number = 50,
  ): Promise<JackpotAward[]> {
    const jackpot = await this.getJackpotByToken(stakeToken);
    if (!jackpot) return [];

    return prisma.jackpotAward.findMany({
      where: { jackpotId: jackpot.id },
      orderBy: { createdAt: "desc" },
      take: limit,
    });
  }

  /** Awards visible in a player's profile / claim inbox. */
  async getWinnerAwards(winnerId: string, limit = 50): Promise<JackpotAward[]> {
    return prisma.jackpotAward.findMany({
      where: { winnerId },
      orderBy: { createdAt: "desc" },
      take: limit,
    });
  }

  async updateAwardStatus(
    awardId: string,
    status: JackpotAwardStatus,
    txHash?: string,
    failureReason?: string | null,
  ): Promise<JackpotAward> {
    return prisma.jackpotAward.update({
      where: { id: awardId },
      data: {
        status,
        txHash: txHash || undefined,
        failureReason: failureReason === undefined ? undefined : failureReason,
        attempts: status === JackpotAwardStatus.failed ? { increment: 1 } : undefined,
        paidAt: status === JackpotAwardStatus.paid ? new Date() : undefined,
      },
    });
  }

  /** Reconcile the database balance against the funded on-chain balance. */
  async reconcileBalance(stakeToken: string): Promise<{
    dbBalanceAtomic: string;
    onChainBalanceAtomic: string;
    deltaAtomic: string;
    reconciledAt: string;
  } | null> {
    const jackpot = await this.getJackpotByToken(stakeToken);
    if (!jackpot) return null;

    const onChainBalanceAtomic = this.fundingAdapter
      ? await this.fundingAdapter.readOnChainBalance(stakeToken)
      : jackpot.balanceAtomic;
    const deltaAtomic = jackpot.balanceAtomic - onChainBalanceAtomic;

    if (deltaAtomic !== 0n) {
      logger.warn(
        { stakeToken, dbBalanceAtomic: jackpot.balanceAtomic.toString(), onChainBalanceAtomic: onChainBalanceAtomic.toString() },
        "JackpotService.reconcileBalance: database balance differs from on-chain funding",
      );
    }

    await prisma.jackpot.update({
      where: { id: jackpot.id },
      data: {
        onChainBalanceAtomic,
        lastReconciledAt: new Date(),
      },
    });

    return {
      dbBalanceAtomic: jackpot.balanceAtomic.toString(),
      onChainBalanceAtomic: onChainBalanceAtomic.toString(),
      deltaAtomic: deltaAtomic.toString(),
      reconciledAt: new Date().toISOString(),
    };
  }

  /** Route an accumulated fee share to the on-chain jackpot funding account. */
  async fundFromFees(
    stakeToken: string,
    amountAtomic: bigint,
    idempotencyKey: string,
  ): Promise<{ txHash: string; balanceAtomic: string } | null> {
    if (!this.fundingAdapter) return null;
    const txHash = await this.fundingAdapter.fund(stakeToken, amountAtomic, idempotencyKey);
    const jackpot = await this.updateJackpotBalanceByToken(stakeToken, amountAtomic);
    if (!jackpot) return null;
    await prisma.jackpot.update({
      where: { id: jackpot.id },
      data: { fundingTxHash: txHash },
    });
    return { txHash, balanceAtomic: jackpot.balanceAtomic.toString() };
  }

  private async updateJackpotBalanceByToken(stakeToken: string, amountAtomic: bigint) {
    const jackpot = await this.getJackpotByToken(stakeToken);
    if (!jackpot) return null;
    return this.updateJackpotBalance(jackpot.id, amountAtomic, true);
  }

  async evaluateAwardRule(
    arenaId: string,
    winnerId: string,
    roundsSurvived: number,
  ): Promise<boolean> {
    const jackpot = await prisma.jackpot.findFirst({
      where: { awardRule: "PERFECT_STREAK" },
    });

    if (!jackpot || !jackpot.awardThreshold) return false;
    return roundsSurvived >= jackpot.awardThreshold;
  }
}

export const jackpotService = new JackpotService();

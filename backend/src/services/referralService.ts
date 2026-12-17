import { PrismaClient } from "@prisma/client";
import { randomBytes } from "crypto";
import type { PaymentService } from "./paymentService";
import type { TransactionRepository } from "../repositories/transactionRepository";
import { Amount, type AssetDescriptor } from "../domain/amount";

const STAKE_DECIMALS = 7;
const STAKE_SCALE = 10n ** BigInt(STAKE_DECIMALS);
const STAKE_ASSET: AssetDescriptor = { code: "USDC", decimals: STAKE_DECIMALS };

function toBaseUnits(value: number): bigint {
  if (!Number.isFinite(value) || value < 0) throw new Error("Stake amount is invalid");
  const fixed = value.toFixed(STAKE_DECIMALS);
  const [whole, fraction = ""] = fixed.split(".");
  return BigInt(whole) * STAKE_SCALE + BigInt(fraction.padEnd(STAKE_DECIMALS, "0"));
}

function fromBaseUnits(value: string): string {
  if (!/^\d+$/.test(value)) throw new Error("Referral reward amount is invalid");
  const units = BigInt(value);
  const whole = units / STAKE_SCALE;
  const fraction = (units % STAKE_SCALE).toString().padStart(STAKE_DECIMALS, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

const QUALIFICATION_THRESHOLD = {
  minArenaCount: 3,
  minStakeUsd: 5,
};

const ATTRIBUTION_WINDOW_HOURS = 30 * 24; // 30 days

export class ReferralService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly rewardBps = 500,
    private readonly paymentService?: Pick<PaymentService, "createPayoutTransaction">,
    private readonly transactions?: TransactionRepository,
  ) {}

  /**
   * Generate a new referral code for a player
   */
  async generateReferralCode(referrerId: string): Promise<string> {
    const code = randomBytes(8).toString("hex").toUpperCase();
    const attributionWindowExpiresAt = new Date(
      Date.now() + ATTRIBUTION_WINDOW_HOURS * 60 * 60 * 1000,
    );

    await this.prisma.referralCode.create({
      data: {
        referrerId,
        code,
        attributionWindowExpiresAt,
      },
    });

    return code;
  }

  /**
   * Get or create referral code for a player
   */
  async getOrCreateReferralCode(referrerId: string): Promise<string> {
    const existing = await this.prisma.referralCode.findFirst({
      where: { referrerId },
      select: { code: true },
    });

    if (existing) {
      return existing.code;
    }

    return this.generateReferralCode(referrerId);
  }

  /**
   * Attribute a signup to a referral code (called on first login)
   * Returns the referrer ID if attribution was successful, null if invalid/expired
   */
  async attributeSignup(
    referralCode: string,
    refereeId: string,
  ): Promise<string | null> {
    const now = new Date();

    const codeRecord = await this.prisma.referralCode.findUnique({
      where: { code: referralCode },
      include: { referrer: true },
    });

    if (
      !codeRecord ||
      codeRecord.attributionWindowExpiresAt < now ||
      codeRecord.referrerId === refereeId
    ) {
      // Invalid code, expired, or self-referral
      return null;
    }

    // Check if referee already has a referral reward for this code
    const existing = await this.prisma.referralReward.findUnique({
      where: {
        referralCodeId_refereeId: {
          referralCodeId: codeRecord.id,
          refereeId,
        },
      },
    });

    if (existing) {
      return null; // Already attributed
    }

    // Create pending reward entry
    await this.prisma.referralReward.create({
      data: {
        referralCodeId: codeRecord.id,
        refereeId,
        state: "pending",
      },
    });

    return codeRecord.referrerId;
  }

  /**
   * Check and update qualification status for a referee
   * Called after each arena completion
   */
  async updateQualificationStatus(refereeId: string): Promise<void> {
    const rewards = await this.prisma.referralReward.findMany({
      where: {
        refereeId,
        state: "pending",
      },
    });

    if (rewards.length === 0) {
      return;
    }

    const referee = await this.prisma.user.findUnique({ where: { id: refereeId }, select: { walletAddress: true } });
    if (referee) {
      const sybilFlag = await this.prisma.sybilFlag.findFirst({
        where: {
          walletAddress: referee.walletAddress,
          OR: [{ reviewedAt: null }, { reviewDecision: "confirmed" }],
        },
        select: { riskScore: true, reviewDecision: true },
      });
      if (sybilFlag) {
        await this.prisma.referralReward.updateMany({
          where: { refereeId, state: "pending" },
          data: sybilFlag.reviewDecision === "confirmed"
            ? { sybilRiskScore: sybilFlag.riskScore, state: "revoked", revokeReason: "confirmed_sybil_activity" }
            : { sybilRiskScore: sybilFlag.riskScore },
        });
        return;
      }
    }

    // Count unique arenas where referee participated (has elimination log)
    const arenaIds = await this.prisma.eliminationLog.findMany({
      where: { userId: refereeId },
      select: { roundId: true },
      distinct: ["roundId"],
    });

    // Get round arena mapping
    const rounds = await this.prisma.round.findMany({
      where: { id: { in: arenaIds.map((a) => a.roundId) } },
      select: { arenaId: true },
      distinct: ["arenaId"],
    });

    // Get total stake from pools for those arenas
    const stakeData = await this.prisma.pool.aggregate({
      _sum: { stakeAmount: true },
      where: { arenaId: { in: rounds.map((r) => r.arenaId) } },
    });

    const arenaCount = rounds.length;
    const totalStake = stakeData._sum.stakeAmount || 0;
    const totalStakeUnits = toBaseUnits(totalStake);

    if (
      arenaCount >= QUALIFICATION_THRESHOLD.minArenaCount &&
      totalStakeUnits >= BigInt(QUALIFICATION_THRESHOLD.minStakeUsd) * STAKE_SCALE
    ) {
      const totalStakeAmount = Amount.ofUnits(totalStakeUnits, STAKE_ASSET);
      const rewardAmount = totalStakeAmount.multiplyBps(this.rewardBps);
      if (rewardAmount.units <= 0n) return;
      await this.prisma.referralReward.updateMany({
        where: {
          refereeId,
          state: "pending",
        },
        data: {
          state: "qualified",
          arenaCount,
          totalStake,
          qualifiedAt: new Date(),
          rewardAmountBaseUnits: rewardAmount.units.toString(),
          rewardBps: this.rewardBps,
        },
      });
    }
  }

  /**
   * Get referral dashboard data for a player
   */
  async getReferralDashboard(referrerId: string) {
    const referralCode = await this.prisma.referralCode.findFirst({
      where: { referrerId },
      select: { code: true },
    });

    const rewards = await this.prisma.referralReward.findMany({
      where: {
        referralCode: {
          referrerId,
        },
      },
      include: {
        referee: {
          select: { walletAddress: true },
        },
      },
      orderBy: { createdAt: "desc" },
    });

    const paidUnits = rewards
      .filter((r) => r.state === "paid")
      .reduce((sum, r) => sum + BigInt(r.rewardAmountBaseUnits || "0"), 0n);
    const pendingUnits = rewards
      .filter((r) => r.state === "qualified" || r.state === "submitted" || r.state === "failed")
      .reduce((sum, r) => sum + BigInt(r.rewardAmountBaseUnits || "0"), 0n);
    const stats = {
      totalReferrals: rewards.length,
      activeReferrals: rewards.filter((r) => r.state === "pending").length,
      qualifiedReferrals: rewards.filter((r) => r.state === "qualified").length,
      paidReferrals: rewards.filter((r) => r.state === "paid").length,
      submittedReferrals: rewards.filter((r) => r.state === "submitted").length,
      failedReferrals: rewards.filter((r) => r.state === "failed").length,
      totalEarnings: Amount.ofUnits(paidUnits, STAKE_ASSET).format(),
      pendingRewards: Amount.ofUnits(pendingUnits, STAKE_ASSET).format(),
    };

    return {
      code: referralCode?.code || null,
      referrals: rewards.map((r) => ({
        id: r.id,
        referee: r.referee.walletAddress,
        state: r.state,
        arenaCount: r.arenaCount,
        totalStake: r.totalStake,
        rewardAmount: r.rewardAmountBaseUnits
          ? Amount.ofUnits(BigInt(r.rewardAmountBaseUnits), STAKE_ASSET).format()
          : null,
        qualifiedAt: r.qualifiedAt,
        paidAt: r.paidAt,
        payoutTxHash: r.payoutTxHash,
        failureReason: r.failureReason,
      })),
      stats,
    };
  }

  /**
   * Mark rewards as paid (called by payout system)
   */
  async markAsPaid(rewardIds: string[]): Promise<void> {
    await this.prisma.referralReward.updateMany({
      where: { id: { in: rewardIds }, state: "qualified" },
      data: { state: "paid", paidAt: new Date() },
    });
  }

  /** Build referral payments in the same durable transaction queue as arena payouts. */
  async settleQualified(limit = 25): Promise<{ queued: number; failed: number }> {
    if (!this.paymentService) throw new Error("Referral payout pipeline is unavailable");
    const rewards = await this.prisma.referralReward.findMany({
      where: {
        state: { in: ["qualified", "failed"] },
        payoutTransactionId: null,
        OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: new Date() } }],
      },
      include: { referralCode: { include: { referrer: { select: { walletAddress: true } } } } },
      orderBy: { qualifiedAt: "asc" },
      take: Math.min(Math.max(limit, 1), 100),
    });
    let queued = 0;
    let failed = 0;
    for (const reward of rewards) {
      try {
        const amount = fromBaseUnits(reward.rewardAmountBaseUnits ?? "");
        const result = await this.paymentService.createPayoutTransaction({
          payoutId: `referral:${reward.id}`,
          payoutType: "referral",
          referralRewardId: reward.id,
          destinationAccount: reward.referralCode.referrer.walletAddress,
          amount,
          asset: "USDC",
          idempotencyKey: reward.idempotencyKey,
        }, "referral-settlement");
        await this.prisma.referralReward.update({
          where: { id: reward.id },
          data: {
            state: "submitted",
            payoutTransactionId: result.transaction.id,
            submittedAt: new Date(),
            attempts: { increment: 1 },
            failureReason: null,
            nextAttemptAt: null,
          },
        });
        queued += 1;
      } catch (error) {
        const attempts = reward.attempts + 1;
        await this.prisma.referralReward.update({
          where: { id: reward.id },
          data: {
            state: "failed",
            attempts,
            failureReason: error instanceof Error ? error.message.slice(0, 500) : "Payout creation failed",
            nextAttemptAt: new Date(Date.now() + Math.min(60 * 60_000, 30_000 * 2 ** Math.min(attempts, 7))),
          },
        });
        failed += 1;
      }
    }
    return { queued, failed };
  }

  async reconcileSubmittedPayouts(): Promise<void> {
    if (!this.transactions) return;
    const rewards = await this.prisma.referralReward.findMany({
      where: { state: "submitted", payoutTransactionId: { not: null } },
      select: { id: true, payoutTransactionId: true },
      take: 100,
    });
    for (const reward of rewards) {
      if (!reward.payoutTransactionId) continue;
      const transaction = await this.transactions.findById(reward.payoutTransactionId);
      if (transaction?.status === "confirmed") {
        await this.prisma.referralReward.updateMany({
          where: { id: reward.id, state: "submitted" },
          data: { state: "paid", paidAt: transaction.confirmedAt ?? new Date(), payoutTxHash: transaction.txHash ?? null },
        });
      } else if (transaction && ["failed", "dead"].includes(transaction.status)) {
        await this.prisma.referralReward.updateMany({
          where: { id: reward.id, state: "submitted" },
          data: {
            state: "failed",
            failureReason: transaction.errorMessage ?? "Referral payout transaction failed",
            nextAttemptAt: new Date(Date.now() + 60_000),
            payoutTransactionId: null,
          },
        });
      }
    }
  }

  /**
   * Revoke a reward (e.g., self-referral detected, budget exhausted)
   */
  async revokeReward(rewardId: string, reason: string): Promise<void> {
    await this.prisma.referralReward.update({
      where: { id: rewardId },
      data: { state: "revoked", revokeReason: reason },
    });
  }
}

export const referralService = (prisma: PrismaClient) =>
  new ReferralService(prisma);

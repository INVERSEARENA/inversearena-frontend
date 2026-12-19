import type { PrismaClient } from "@prisma/client";
import type { TransactionRepository } from "../repositories/transactionRepository";
import type { ClaimInboxRefundCandidate } from "./claimInboxService";
import type { CancellationRecoveryService } from "./cancellationRecoveryService";

export interface PayoutClaimSource {
  list(walletAddress: string, limit: number, cursor: { updatedAt: Date; id: string } | null): ReturnType<TransactionRepository["listByDestination"]>;
}

/** Adapter over Mongo payout records, scoped to the requesting wallet. */
export class TransactionPayoutClaimSource implements PayoutClaimSource {
  constructor(private readonly transactions: TransactionRepository) {}

  list(walletAddress: string, limit: number, cursor: { updatedAt: Date; id: string } | null) {
    return this.transactions.listByDestination(walletAddress, limit, cursor);
  }
}

function refundAmountToStroops(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) return "0";
  return Math.floor(amount * 10_000_000).toString();
}

/** Adapter over PostgreSQL cancellation recovery for one wallet. */
export function createCancellationRefundClaimSource(
  prisma: PrismaClient,
  cancellation: CancellationRecoveryService,
): (walletAddress: string) => Promise<ClaimInboxRefundCandidate[]> {
  return async (walletAddress) => {
    const rows = await prisma.round.findMany({
      where: {
        OR: [
          { eliminationLogs: { some: { userId: walletAddress } } },
          { allActivePlayerIds: { has: walletAddress } },
        ],
      },
      select: { arenaId: true },
      distinct: ["arenaId"],
      take: 50,
    });

    const budgetMsRaw = Number(process.env.CLAIM_INBOX_VERIFY_BUDGET_MS ?? 1500);
    const budgetMs = Number.isFinite(budgetMsRaw) && budgetMsRaw > 0 ? budgetMsRaw : 1500;
    const arenaIds = rows.map((row) => row.arenaId);
    const recoveries =
      typeof cancellation.getArenaRecoveries === "function"
        ? await cancellation.getArenaRecoveries(arenaIds, { budgetMs })
        : (
            await Promise.all(
              arenaIds.map((arenaId) => cancellation.getArenaRecovery(arenaId)),
            )
          ).filter((r): r is NonNullable<typeof r> => r !== null);

    const candidates: ClaimInboxRefundCandidate[] = [];
    for (const recovery of recoveries) {
      for (const participant of recovery.participants) {
        if (participant.walletAddress !== walletAddress) continue;
        candidates.push({
          arenaId: participant.arenaId,
          arenaName: participant.arenaName,
          walletAddress: participant.walletAddress,
          assetCode: "XLM",
          refundAmountStroops: refundAmountToStroops(participant.refundAmount),
          recoveryStatus: participant.recoveryStatus,
          txHash: participant.txHash ?? null,
          confirmedAt: participant.confirmedAt ?? null,
          updatedAt: participant.submittedAt ? new Date(participant.submittedAt) : null,
        });
      }
    }
    return candidates;
  };
}

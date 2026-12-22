import type { PrismaClient } from "@prisma/client";
import type { TransactionRepository } from "../repositories/transactionRepository";
import type { ClaimInboxRefundCandidate } from "./claimInboxService";
import type { CancellationRecoveryService } from "./cancellationRecoveryService";
import { getChainReaders } from "./chain";
import { hasReadValue } from "../types/onChainRead";
import { WindDownStatus } from "@prisma/client";

/** Wind-down arenas inspected per inbox request. */
const WIND_DOWN_SCAN_LIMIT = 50;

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

/**
 * Refunds from arenas the keeper wound down (#1973). A lobby-phase arena has
 * no Round rows, so the round-based source above never finds its players;
 * membership comes from the arena's on-chain roster instead. The inbox's
 * on-chain verifier still decides whether the refund is claimable.
 */
export function createWindDownRefundClaimSource(
  prisma: Pick<PrismaClient, "arenaWindDown">,
): (walletAddress: string) => Promise<ClaimInboxRefundCandidate[]> {
  return async (walletAddress) => {
    const rows = await prisma.arenaWindDown.findMany({
      where: { status: WindDownStatus.submitted },
      orderBy: { updatedAt: "desc" },
      take: WIND_DOWN_SCAN_LIMIT,
      select: { arenaId: true, updatedAt: true, txHash: true },
    });
    const candidates: ClaimInboxRefundCandidate[] = [];
    for (const row of rows) {
      const players = await getChainReaders().arena.readPlayers(row.arenaId);
      if (!hasReadValue(players) || !players.value.includes(walletAddress)) continue;
      const config = await getChainReaders().arena.getPoolConfig(row.arenaId);
      candidates.push({
        arenaId: row.arenaId,
        arenaName: null,
        walletAddress,
        assetCode: "XLM",
        refundAmountStroops: config.entryFee.toString(),
        recoveryStatus: "refundable",
        txHash: row.txHash,
        updatedAt: row.updatedAt,
      });
    }
    return candidates;
  };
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

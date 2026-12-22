import type { EliminationLog, Pool, PrismaClient } from "@prisma/client";
import { prisma as defaultPrisma } from "../db/prisma";
import type { DecodedCursorResult } from "../utils/keysetPagination";

export type EliminationLogWithRound = EliminationLog & { round: { roundNumber: number } };

export class PoolService {
  constructor(private readonly prisma: PrismaClient = defaultPrisma) {}

  async createPool(arenaId: string, stakeAmount: number): Promise<Pool> {
    const pool = await this.prisma.pool.create({ data: { arenaId, stakeAmount } });
    // #1979: keep the precomputed arena stats snapshot current on player join.
    const stats = (this.prisma as unknown as {
      arenaStats?: { upsert: (args: unknown) => Promise<unknown> };
    }).arenaStats;
    if (stats) {
      const players = await this.prisma.pool.count({ where: { arenaId } });
      await stats.upsert({
        where: { arenaId },
        create: { arenaId, players },
        update: { players, version: { increment: 1 } },
      });
    }
    return pool;
  }

  /** The arena a pool belongs to, or null when the pool does not exist. */
  async findArenaId(poolId: string): Promise<string | null> {
    const pool = await this.prisma.pool.findUnique({
      where: { id: poolId },
      select: { arenaId: true },
    });
    return pool?.arenaId ?? null;
  }

  /**
   * One page (limit + 1 rows, so the caller can detect `hasMore`) of an arena's
   * eliminations, newest first. Keyset cursors seek on (eliminatedAt, id);
   * legacy cursors fall back to an offset. O(limit) rows read with an index
   * seek for keyset cursors.
   */
  listEliminations(
    arenaId: string,
    decoded: DecodedCursorResult,
    limit: number,
  ): Promise<EliminationLogWithRound[]> {
    let where: Record<string, unknown> = { round: { arenaId } };
    let skip: number | undefined;

    if (decoded.mode === "keyset") {
      const lastEliminatedAt = new Date(decoded.cursor.sortValues.eliminatedAt as string);
      where = {
        round: { arenaId },
        OR: [
          { eliminatedAt: { lt: lastEliminatedAt } },
          { eliminatedAt: lastEliminatedAt, id: { lt: decoded.cursor.id } },
        ],
      };
    } else if (decoded.mode === "legacy") {
      skip = decoded.offset;
    }

    return this.prisma.eliminationLog.findMany({
      where,
      orderBy: [{ eliminatedAt: "desc" }, { id: "desc" }],
      take: limit + 1,
      ...(skip !== undefined ? { skip } : {}),
      include: { round: { select: { roundNumber: true } } },
    });
  }
}

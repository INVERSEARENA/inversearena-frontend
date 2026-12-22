/**
 * #1979 — arena stats computed from SQL aggregates and typed stake columns.
 * Golden test: the new path produces the same visible stats output as the
 * old row-loading/JSON calculation, without loading elimination rows or
 * parsing metadata.playerChoices.
 */
import { describe, expect, it, jest } from "@jest/globals";
import { ArenaStatsService } from "../../src/services/arenaStatsService";

function buildPrisma(overrides: {
  precomputed?: Record<string, unknown> | null;
  eliminations?: number;
  latestRoundStakeAtomic?: bigint;
}) {
  const upsert = jest.fn(async () => ({}));
  const aggregate = jest.fn(async () => ({
    _sum: { stakeAtomic: overrides.latestRoundStakeAtomic ?? 0n },
  }));
  const eliminationFindMany = jest.fn(async () => {
    throw new Error("eliminationLog.findMany must not be called");
  });
  const prisma = {
    arena: {
      findFirst: jest.fn(async () => ({
        id: "arena-1",
        metadata: { minStake: 50, stakeToken: "XLM" },
        rounds: [
          {
            id: "round-1",
            roundNumber: 1,
            state: "RESOLVED",
            metadata: { oracleYield: 10, playerChoices: [{ stake: 50 }] },
          },
          {
            id: "round-2",
            roundNumber: 2,
            state: "OPEN",
            // Deliberately wrong JSON stake: stats must ignore it.
            metadata: { playerChoices: [{ stake: 999999 }] },
          },
        ],
      })),
    },
    arenaStats: {
      findUnique: jest.fn(async () => overrides.precomputed ?? null),
      upsert,
    },
    pool: { count: jest.fn(async () => 3) },
    eliminationLog: { findMany: eliminationFindMany },
    roundChoice: { aggregate },
    $queryRaw: jest.fn(async () => [{ count: BigInt(overrides.eliminations ?? 1) }]),
  };
  return { prisma, upsert, aggregate, eliminationFindMany };
}

const reader = { getSnapshotOrThrow: jest.fn(async () => { throw new Error("no rpc"); }) };

describe("ArenaStatsService SQL aggregates (#1979)", () => {
  it("golden output matches legacy semantics using aggregates and typed stakes", async () => {
    // 2 players * 60 XLM in base units = 120 * 10^7.
    const { prisma, upsert, aggregate, eliminationFindMany } = buildPrisma({
      eliminations: 1,
      latestRoundStakeAtomic: 1_200_000_000n,
    });
    const service = new ArenaStatsService(prisma as never, reader as never);

    const stats = await service.getArenaStats("arena-1");

    expect(stats).toMatchObject({
      arenaId: "arena-1",
      currentPot: 120,
      playerCount: 3,
      survivorCount: 2,
      currentRound: 2,
      entryFee: 50,
      stakeToken: "XLM",
      yieldAccrued: 10,
    });
    expect(eliminationFindMany).not.toHaveBeenCalled();
    expect(aggregate).toHaveBeenCalledWith({ _sum: { stakeAtomic: true }, where: { roundId: "round-2" } });
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    // Self-heal writes the precomputed snapshot with the bigint pot.
    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { arenaId: "arena-1" },
        create: expect.objectContaining({ currentPotAtomic: 1_200_000_000n }),
      }),
    );
  });

  it("uses the precomputed snapshot directly when present", async () => {
    const { prisma, upsert, aggregate } = buildPrisma({
      precomputed: {
        players: 3,
        eliminations: 1,
        yieldAccrued: 10,
        currentPotAtomic: 1_200_000_000n,
      },
    });
    const service = new ArenaStatsService(prisma as never, reader as never);

    const stats = await service.getArenaStats("arena-1");

    expect(stats.currentPot).toBe(120);
    expect(stats.currentRound).toBe(2);
    expect(aggregate).not.toHaveBeenCalled();
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
    expect(upsert).not.toHaveBeenCalled();
  });

  it("returns zero pot for a round with missing stake data", async () => {
    const { prisma } = buildPrisma({ precomputed: null, eliminations: 0, latestRoundStakeAtomic: 0n });
    const service = new ArenaStatsService(prisma as never, reader as never);
    const stats = await service.getArenaStats("arena-1");
    expect(stats.currentPot).toBe(0);
  });
});

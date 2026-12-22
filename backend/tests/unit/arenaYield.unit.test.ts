import {
  ArenaYieldService,
  RoundYieldMaterializer,
  computeYieldPoints,
} from "../../src/services/arenaYieldService";
import { getAssetMetadata } from "../../src/types/asset";

/**
 * Per-arena yield time-series (#1568), served from materialized
 * round_yield_points (#1978).
 */

type Row = Record<string, any>;

function moneyYield(atomic: string) {
  return {
    userId: "user-1",
    amount: { atomicAmount: atomic, asset: { code: "USDC", decimals: 6 } },
    yieldAmount: { atomicAmount: atomic, asset: { code: "USDC", decimals: 6 } },
  };
}

function round(roundNumber: number, metadata: unknown, state = "RESOLVED") {
  return {
    id: `round-${roundNumber}`,
    arenaId: "arena-1",
    roundNumber,
    state,
    metadata,
    updatedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, roundNumber)),
  };
}

function inRange(value: number, filter: Row | number | undefined): boolean {
  if (filter === undefined) return true;
  if (typeof filter === "number") return value === filter;
  if (filter.gt !== undefined && !(value > filter.gt)) return false;
  if (filter.gte !== undefined && !(value >= filter.gte)) return false;
  if (filter.lt !== undefined && !(value < filter.lt)) return false;
  if (filter.in !== undefined && !filter.in.includes(value)) return false;
  return true;
}

/** In-memory stand-in for the Prisma calls the yield code makes. */
function makePrisma(rounds: Row[], stakeToken = "USDC") {
  const points: Row[] = [];
  const calls: string[] = [];
  const arena = { id: "arena-1", metadata: { stakeToken } };
  const matchRound = (where: Row) => (r: Row) =>
    r.arenaId === where.arenaId &&
    inRange(r.roundNumber, where.roundNumber) &&
    (!where.state ||
      (typeof where.state === "string" ? r.state === where.state : where.state.in.includes(r.state)));
  const prisma: any = {
    arena: {
      findFirst: async ({ where }: Row) => (where.id === arena.id ? arena : null),
      findUnique: async ({ where }: Row) => (where.id === arena.id ? arena : null),
    },
    round: {
      findMany: async ({ where }: Row) => {
        calls.push(`round.findMany:${JSON.stringify(where.roundNumber ?? null)}`);
        return rounds.filter(matchRound(where)).sort((a, b) => a.roundNumber - b.roundNumber);
      },
      findFirst: async ({ where }: Row) => rounds.find(matchRound(where)) ?? null,
    },
    roundYieldPoint: {
      findMany: async ({ where, take }: Row) =>
        points
          .filter((p) => p.arenaId === where.arenaId && inRange(p.roundNumber, where.roundNumber))
          .sort((a, b) => a.roundNumber - b.roundNumber)
          .slice(0, take),
      findFirst: async ({ where }: Row) =>
        points
          .filter((p) => p.arenaId === where.arenaId && inRange(p.roundNumber, where.roundNumber))
          .sort((a, b) => b.roundNumber - a.roundNumber)[0] ?? null,
      deleteMany: ({ where }: Row) => async () => {
        for (let i = points.length - 1; i >= 0; i -= 1) {
          if (points[i]!.arenaId === where.arenaId && inRange(points[i]!.roundNumber, where.roundNumber)) {
            points.splice(i, 1);
          }
        }
      },
      createMany: ({ data }: Row) => async () => {
        for (const row of data) points.push({ ...row, updatedAt: new Date(0) });
      },
    },
    $transaction: async (ops: Array<() => Promise<unknown>>) => {
      for (const op of ops) await op();
    },
  };
  return { prisma, points, calls };
}

/** The pre-#1978 implementation, kept here as the golden reference. */
function legacySeries(rounds: Row[], decimals: number) {
  const ordered = rounds
    .filter((r) => r.state === "RESOLVED" || r.state === "SETTLED")
    .sort((a, b) => a.roundNumber - b.roundNumber);
  const format = (atomic: bigint) => {
    const base = 10n ** BigInt(decimals);
    const neg = atomic < 0n;
    const abs = neg ? -atomic : atomic;
    return `${neg ? "-" : ""}${abs / base}.${(abs % base).toString().padStart(decimals, "0")}`;
  };
  return computeYieldPoints(ordered, decimals).map((p, i) => ({
    round: p.roundNumber,
    timestamp: ordered[i]!.updatedAt.toISOString(),
    rateBps: p.rateBps,
    accrued: format(p.accruedAtomic),
    cumulative: format(p.cumulativeAtomic),
  }));
}

async function readAll(service: ArenaYieldService, limit: number) {
  const all = [];
  let cursor: string | undefined;
  do {
    const page = await service.getYieldSeries("arena-1", { limit, cursor });
    all.push(...page.points);
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return all;
}

describe("ArenaYieldService", () => {
  it("builds an ordered series with decimal-string amounts and cumulative totals", async () => {
    const { prisma } = makePrisma([
      round(1, { oracleYield: 5, resolution: { payouts: [moneyYield("5000000")] } }),
      round(2, { oracleYield: 2.5, resolution: { payouts: [moneyYield("2500000")] } }),
    ]);
    await new RoundYieldMaterializer(prisma).materializeFrom("arena-1");

    const series = await new ArenaYieldService(prisma).getYieldSeries("arena-1");

    expect(series).toMatchObject({ arenaId: "arena-1", asset: "USDC", assetDecimals: 6 });
    expect(series.points).toEqual([
      { round: 1, timestamp: "2026-01-01T00:00:01.000Z", rateBps: "500", accrued: "5.000000", cumulative: "5.000000" },
      { round: 2, timestamp: "2026-01-01T00:00:02.000Z", rateBps: "250", accrued: "2.500000", cumulative: "7.500000" },
    ]);
    expect(series.hasMore).toBe(false);
    expect(series.nextCursor).toBeNull();
    expect(series.finished).toBe(false);
  });

  it("emits zero-accrual rounds and null rates instead of gaps", async () => {
    const { prisma } = makePrisma([
      round(1, { resolution: { payouts: [] } }),
      round(2, { oracleYield: 0, resolution: { payouts: [] } }, "SETTLED"),
    ]);
    await new RoundYieldMaterializer(prisma).materializeFrom("arena-1");

    const series = await new ArenaYieldService(prisma).getYieldSeries("arena-1");

    expect(series.points.map((p) => [p.accrued, p.rateBps])).toEqual([
      ["0.000000", null],
      ["0.000000", "0"],
    ]);
    expect(series.finished).toBe(true);
  });

  it("returns an empty series for arenas with zero resolved rounds", async () => {
    const { prisma } = makePrisma([round(1, {}, "OPEN")]);
    await new RoundYieldMaterializer(prisma).materializeFrom("arena-1");
    const series = await new ArenaYieldService(prisma).getYieldSeries("arena-1");
    expect(series.points).toEqual([]);
    expect(series.hasMore).toBe(false);
  });

  it("throws not found for unknown arenas", async () => {
    const { prisma } = makePrisma([]);
    await expect(new ArenaYieldService(prisma).getYieldSeries("missing")).rejects.toThrow(/not found/);
  });

  it("matches the previous full-scan implementation exactly (golden)", async () => {
    const rounds = Array.from({ length: 1000 }, (_, i) =>
      round(
        i + 1,
        i % 7 === 0
          ? { resolution: { payouts: [] } }
          : {
              oracleYield: (i % 13) / 4,
              resolution: { payouts: [moneyYield(String(1000 + i * 37)), { yieldAmount: 0.25 }] },
            },
        i === 999 ? "SETTLED" : "RESOLVED",
      ),
    );
    const { prisma } = makePrisma(rounds);
    await new RoundYieldMaterializer(prisma).materializeFrom("arena-1");

    const golden = legacySeries(rounds, 6);
    expect(await readAll(new ArenaYieldService(prisma), 100)).toEqual(golden);
    expect(await readAll(new ArenaYieldService(prisma), 37)).toEqual(golden);
  });

  it("reads one keyset page instead of every round", async () => {
    const rounds = Array.from({ length: 1000 }, (_, i) =>
      round(i + 1, { oracleYield: 1, resolution: { payouts: [moneyYield("1000000")] } }),
    );
    const { prisma, calls } = makePrisma(rounds);
    await new RoundYieldMaterializer(prisma).materializeFrom("arena-1");
    calls.length = 0;

    const page1 = await new ArenaYieldService(prisma).getYieldSeries("arena-1", { limit: 2 });
    const page2 = await new ArenaYieldService(prisma).getYieldSeries("arena-1", {
      limit: 2,
      cursor: page1.nextCursor!,
    });

    expect(page2.points.map((p) => [p.round, p.cumulative])).toEqual([
      [3, "3.000000"],
      [4, "4.000000"],
    ]);
    // Only the page's rounds are fetched (for timestamps), never the full arena.
    expect(calls).toEqual(['round.findMany:{"in":[1,2]}', 'round.findMany:{"in":[3,4]}']);
  });

  it("materializes idempotently and repairs later totals after a re-resolution", async () => {
    const rounds = [
      round(1, { resolution: { payouts: [moneyYield("1000000")] } }),
      round(2, { resolution: { payouts: [moneyYield("1000000")] } }),
      round(3, { resolution: { payouts: [moneyYield("1000000")] } }),
    ];
    const { prisma, points } = makePrisma(rounds);
    const materializer = new RoundYieldMaterializer(prisma);
    await materializer.materializeFrom("arena-1", 1);
    await materializer.materializeFrom("arena-1", 3);
    await materializer.materializeFrom("arena-1", 3);
    expect(points).toHaveLength(3);

    // Round 2 is re-resolved after a dispute with a larger payout.
    rounds[1]!.metadata = { resolution: { payouts: [moneyYield("4000000")] } };
    await materializer.materializeFrom("arena-1", 2);

    const series = await new ArenaYieldService(prisma).getYieldSeries("arena-1");
    expect(series.points.map((p) => p.cumulative)).toEqual(["1.000000", "5.000000", "6.000000"]);
  });

  it("rebuilds from round 1 when earlier rounds were never materialized", async () => {
    const rounds = [
      round(1, { resolution: { payouts: [moneyYield("1000000")] } }),
      round(2, { resolution: { payouts: [moneyYield("2000000")] } }),
    ];
    const { prisma } = makePrisma(rounds);
    await new RoundYieldMaterializer(prisma).materializeFrom("arena-1", 2);

    const series = await new ArenaYieldService(prisma).getYieldSeries("arena-1");
    expect(series.points.map((p) => p.cumulative)).toEqual(["1.000000", "3.000000"]);
  });

  it("formats amounts in the arena asset's own decimals", async () => {
    const decimals = getAssetMetadata("XLM").decimals;
    const { prisma } = makePrisma(
      [round(1, { resolution: { payouts: [{ yieldAmount: { atomicAmount: "12345", asset: {} } }] } })],
      "XLM",
    );
    await new RoundYieldMaterializer(prisma).materializeFrom("arena-1");

    const series = await new ArenaYieldService(prisma).getYieldSeries("arena-1");
    expect(series.assetDecimals).toBe(decimals);
    expect(series.points[0]!.accrued).toBe(legacySeries([round(1, { resolution: { payouts: [{ yieldAmount: { atomicAmount: "12345", asset: {} } }] } })], decimals)[0]!.accrued);
  });
});

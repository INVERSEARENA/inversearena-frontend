import type { PrismaClient } from "@prisma/client";
import { getAssetMetadata } from "../types/asset";
import { getConfiguredNetwork } from "../config/network";

/**
 * Per-arena yield time-series (#1568).
 *
 * Each point corresponds to one on-chain `resolve_round` as indexed in the
 * DB by `roundService.resolveRound` (the contract is resolved on-chain
 * first, then the outcome — including `oracleYield` and payout breakdowns —
 * is written to the round's metadata). Rounds without a payout (e.g. no
 * winner yet, or a decreased vault balance) still produce a point with
 * `accrued: "0"` so the series stays gap-free.
 *
 * Amounts are decimal strings in the arena's stake asset with exactly
 * `assetDecimals` fractional digits. `rateBps` is the round's applied yield
 * rate in basis points, derived from the stored `oracleYield` percent
 * (`percent * 100`); it is `null` when the round recorded no rate.
 *
 * Points are materialized into `round_yield_points` when a round resolves
 * (#1978), so a page request is one keyset read instead of a scan of every
 * round. `scripts/backfill-round-yield-points.ts` fills existing arenas.
 */

export interface YieldPoint {
  round: number;
  /** ISO timestamp of the round's last update (resolution time). */
  timestamp: string;
  /** Round yield rate in basis points, as an integer string; null if unknown. */
  rateBps: string | null;
  /** Yield accrued in this round, decimal string in the stake asset. */
  accrued: string;
  /** Running total through this round, decimal string in the stake asset. */
  cumulative: string;
}

export interface YieldSeries {
  arenaId: string;
  asset: string;
  assetDecimals: number;
  points: YieldPoint[];
  nextCursor: string | null;
  hasMore: boolean;
  /** True when the arena has a SETTLED round — the series is immutable. */
  finished: boolean;
}

interface DecodedCursor {
  afterRound: number;
}

function encodeCursor(afterRound: number): string {
  return Buffer.from(JSON.stringify({ afterRound } as DecodedCursor)).toString("base64url");
}

/** The last round number already returned; 0 starts from the beginning. */
function decodeCursor(cursor: string): number {
  try {
    const payload = JSON.parse(
      Buffer.from(cursor, "base64url").toString("utf-8"),
    ) as DecodedCursor;
    if (!Number.isInteger(payload.afterRound) || payload.afterRound < 0) return 0;
    return payload.afterRound;
  } catch {
    return 0;
  }
}

/** Format atomic units as a decimal string with exactly `decimals` places. */
function formatAtomic(atomic: bigint, decimals: number): string {
  const negative = atomic < 0n;
  const abs = negative ? -atomic : atomic;
  const base = 10n ** BigInt(decimals);
  const whole = abs / base;
  const frac = (abs % base).toString().padStart(decimals, "0");
  return `${negative ? "-" : ""}${whole.toString()}.${frac}`;
}

/**
 * Extract an atomic yield amount from a persisted payout `yieldAmount`.
 * Persisted metadata may hold a Money-shaped object (`{atomicAmount, asset}`)
 * or — from older writers — a plain number (display units) or numeric
 * string. Unknown shapes contribute 0 rather than failing the series.
 */
function parseYieldAtomic(value: unknown, decimals: number): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isFinite(value)) {
    return BigInt(Math.round(value * 10 ** decimals));
  }
  if (typeof value === "string") {
    if (/^\d+$/.test(value)) {
      try {
        return BigInt(value);
      } catch {
        return 0n;
      }
    }
    const asDisplay = Number(value);
    if (Number.isFinite(asDisplay)) {
      return BigInt(Math.round(asDisplay * 10 ** decimals));
    }
    return 0n;
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const atomic = record.atomicAmount;
    if (typeof atomic === "string" || typeof atomic === "number") {
      try {
        const big = BigInt(atomic);
        // A plain small integer without asset context is ambiguous; prefer
        // the atomic interpretation only when an asset object is present or
        // the value is a digit string (the Money JSON shape).
        if (typeof atomic === "string" || "asset" in record) return big;
      } catch {
        // fall through to display interpretation below
      }
    }
    const display = Number(record.display ?? record.amount ?? record.value);
    if (Number.isFinite(display)) {
      return BigInt(Math.round(display * 10 ** decimals));
    }
  }
  return 0n;
}

const SERIES_STATES = ["RESOLVED", "SETTLED"];

/** A resolved/settled round as the yield computation needs it. */
export interface YieldRound {
  roundNumber: number;
  metadata: unknown;
}

export interface ComputedYieldPoint {
  roundNumber: number;
  rateBps: string | null;
  accruedAtomic: bigint;
  cumulativeAtomic: bigint;
}

/**
 * Accrued and running yield per round, in round order. `startingCumulative`
 * is the cumulative total through the round before `rounds[0]`.
 */
export function computeYieldPoints(
  rounds: YieldRound[],
  assetDecimals: number,
  startingCumulative = 0n,
): ComputedYieldPoint[] {
  let running = startingCumulative;
  return rounds.map((round) => {
    const roundMetadata = (round.metadata as Record<string, unknown>) ?? {};
    const oracleYield =
      typeof roundMetadata.oracleYield === "number" ? roundMetadata.oracleYield : null;
    const resolution = roundMetadata.resolution as
      | { payouts?: Array<{ yieldAmount?: unknown }> }
      | undefined;
    const payouts = Array.isArray(resolution?.payouts) ? resolution!.payouts! : [];
    const accruedAtomic = payouts.reduce(
      (sum, payout) => sum + parseYieldAtomic(payout?.yieldAmount, assetDecimals),
      0n,
    );
    running += accruedAtomic;
    return {
      roundNumber: round.roundNumber,
      rateBps: oracleYield === null ? null : String(Math.round(oracleYield * 100)),
      accruedAtomic,
      cumulativeAtomic: running,
    };
  });
}

function stakeTokenOf(arenaMetadata: unknown): string {
  const metadata = (arenaMetadata as Record<string, unknown>) ?? {};
  return typeof metadata.stakeToken === "string" && metadata.stakeToken.length > 0
    ? metadata.stakeToken
    : "XLM";
}

function decimalToBigInt(value: { toFixed(dp: number): string } | string | bigint): bigint {
  if (typeof value === "bigint") return value;
  return BigInt(typeof value === "string" ? value : value.toFixed(0));
}

type YieldPrisma = Pick<PrismaClient, "arena" | "round" | "roundYieldPoint" | "$transaction">;

/**
 * Writes `round_yield_points` (#1978). Called when a round resolves, and by
 * the backfill script. Recomputing from `fromRound` onward makes it
 * idempotent on replay and keeps later cumulative totals right when an
 * earlier round is re-resolved after a dispute.
 */
export class RoundYieldMaterializer {
  constructor(private prisma: YieldPrisma) {}

  async materializeFrom(arenaId: string, fromRound = 1): Promise<number> {
    const arena = await this.prisma.arena.findUnique({
      where: { id: arenaId },
      select: { metadata: true },
    });
    if (!arena) return 0;
    const assetDecimals = getAssetMetadata(stakeTokenOf(arena.metadata)).decimals;

    let start = fromRound;
    let startingCumulative = 0n;
    if (start > 1) {
      const previous = await this.prisma.roundYieldPoint.findFirst({
        where: { arenaId, roundNumber: { lt: start } },
        orderBy: { roundNumber: "desc" },
        select: { cumulativeAtomic: true },
      });
      if (previous) {
        startingCumulative = decimalToBigInt(previous.cumulativeAtomic);
      } else {
        // Earlier rounds were never materialized (pre-backfill): rebuild all.
        start = 1;
      }
    }

    const rounds = await this.prisma.round.findMany({
      where: { arenaId, roundNumber: { gte: start }, state: { in: SERIES_STATES } },
      orderBy: [{ roundNumber: "asc" }, { id: "asc" }],
      select: { roundNumber: true, metadata: true },
    });
    const points = computeYieldPoints(rounds, assetDecimals, startingCumulative);

    await this.prisma.$transaction([
      this.prisma.roundYieldPoint.deleteMany({ where: { arenaId, roundNumber: { gte: start } } }),
      this.prisma.roundYieldPoint.createMany({
        data: points.map((point) => ({
          arenaId,
          roundNumber: point.roundNumber,
          rateBps: point.rateBps,
          accruedAtomic: point.accruedAtomic.toString(),
          cumulativeAtomic: point.cumulativeAtomic.toString(),
        })),
      }),
    ]);
    return points.length;
  }
}

export class ArenaYieldService {
  constructor(private prisma: YieldPrisma) {}

  async getYieldSeries(
    arenaId: string,
    options: { limit?: number | undefined; cursor?: string | undefined } = {},
  ): Promise<YieldSeries> {
    const limit = Math.min(Math.max(options.limit ?? 100, 1), 500);
    const afterRound = options.cursor ? decodeCursor(options.cursor) : 0;

    const arena = await this.prisma.arena.findFirst({ where: { id: arenaId, network: getConfiguredNetwork() },});
    if (!arena) {
      throw new Error(`Arena with ID ${arenaId} not found`);
    }
    const stakeToken = stakeTokenOf(arena.metadata);
    const assetDecimals = getAssetMetadata(stakeToken).decimals;

    // Keyset read on the (arena_id, round_number) primary key: one page,
    // no JSON parsing, cumulative already stored per point.
    const rows = await this.prisma.roundYieldPoint.findMany({
      where: { arenaId, roundNumber: { gt: afterRound } },
      orderBy: { roundNumber: "asc" },
      take: limit + 1,
    });
    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit);

    const [pageRounds, settled] = await Promise.all([
      page.length === 0
        ? Promise.resolve([])
        : this.prisma.round.findMany({
            where: {
              arenaId,
              roundNumber: { in: page.map((row) => row.roundNumber) },
              state: { in: SERIES_STATES },
            },
            select: { roundNumber: true, updatedAt: true },
          }),
      this.prisma.round.findFirst({
        where: { arenaId, state: "SETTLED" },
        select: { id: true },
      }),
    ]);
    const updatedAt = new Map(pageRounds.map((round) => [round.roundNumber, round.updatedAt]));

    const points: YieldPoint[] = page.map((row) => ({
      round: row.roundNumber,
      timestamp: (updatedAt.get(row.roundNumber) ?? row.updatedAt).toISOString(),
      rateBps: row.rateBps,
      accrued: formatAtomic(decimalToBigInt(row.accruedAtomic), assetDecimals),
      cumulative: formatAtomic(decimalToBigInt(row.cumulativeAtomic), assetDecimals),
    }));

    const last = page[page.length - 1];
    return {
      arenaId,
      asset: stakeToken,
      assetDecimals,
      points,
      nextCursor: hasMore && last ? encodeCursor(last.roundNumber) : null,
      hasMore,
      finished: settled !== null,
    };
  }
}

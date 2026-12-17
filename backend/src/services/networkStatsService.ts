import type { PrismaClient } from "@prisma/client";

/** Verified, protocol-wide network statistics (#1904).
 *
 * Every field is a database aggregate or a ledger-stamped on-chain read; no
 * random/fabricated values are allowed in this payload. `asOfLedger` lets the
 * frontend badge stale data instead of presenting cached values as live.
 */
export interface NetworkAssetTvl {
  asset: string;
  /** Atomic units, stringified to survive JSON round-trips. */
  amountAtomic: string;
  /** Null when no fresh fiat price is available. */
  fiatUsd: number | null;
}

export interface NetworkStats {
  tvlByAsset: NetworkAssetTvl[];
  liveArenas: number;
  activePlayers24h: number;
  /** Settled prize volume in atomic units of the stake asset. */
  settledVolumeAtomic: string;
  asOfLedger: number | null;
  generatedAt: string;
  /** True when the ledger stamp is missing or lags beyond the threshold. */
  stale: boolean;
  network: string;
}

export interface NetworkStatsOptions {
  /** Injectable clock for deterministic tests. */
  now?: () => Date;
  /** Ledger sequence provider (the cached RPC clock in production). */
  readLedger?: () => Promise<number | null>;
  /** Optional fiat conversion, e.g. priceService.toFiat. */
  toFiat?: (asset: string, amountAtomic: bigint) => Promise<number | null>;
  /** A payload is stale once the ledger has advanced this many ledgers. */
  staleLedgerThreshold?: number;
}

const DEFAULT_STALE_LEDGER_THRESHOLD = 10;
const DEFAULT_NETWORK_LABEL = "all";
const DEFAULT_CACHE_TTL_MS = 30_000;

interface CachedSnapshot {
  stats: NetworkStats;
  computedAtMs: number;
}

export class NetworkStatsService {
  private readonly cache = new Map<string, CachedSnapshot>();

  constructor(
    private readonly prisma: PrismaClient,
    private readonly options: NetworkStatsOptions = {},
  ) {}

  async getNetworkStats(network: string = DEFAULT_NETWORK_LABEL): Promise<NetworkStats> {
    const now = this.options.now ?? (() => new Date());
    const threshold = this.options.staleLedgerThreshold ?? DEFAULT_STALE_LEDGER_THRESHOLD;
    const currentLedger = await this.readLedgerSafely();
    const cached = this.cache.get(network);

    // Cached per ledger: repeated calls within the same ledger (and TTL) reuse
    // the aggregate, but staleness is recomputed against the live ledger.
    if (
      cached &&
      now().getTime() - cached.computedAtMs < DEFAULT_CACHE_TTL_MS &&
      currentLedger !== null &&
      cached.stats.asOfLedger !== null &&
      currentLedger <= cached.stats.asOfLedger
    ) {
      return { ...cached.stats, stale: false };
    }

    const stats = await this.compute(network, now());
    this.cache.set(network, { stats, computedAtMs: now().getTime() });
    return {
      ...stats,
      stale: currentLedger === null || stats.asOfLedger === null ||
        currentLedger - stats.asOfLedger > threshold,
    };
  }

  private async compute(network: string, now: Date): Promise<NetworkStats> {
    const networkFilter = network === DEFAULT_NETWORK_LABEL ? {} : { network };
    const since = new Date(now.getTime() - 24 * 60 * 60 * 1000);

    const [liveArenas, pools, stats, activePlayers, ledger] = await Promise.all([
      this.prisma.arena.count({ where: { ...networkFilter, status: "ACTIVE" } }),
      this.prisma.pool.groupBy({
        by: ["network"],
        where: networkFilter,
        _sum: { stakeAmount: true },
      }),
      this.prisma.arenaStats.aggregate({
        where: { arena: networkFilter },
        _sum: { yieldAccrued: true },
      }),
      // Distinct players with a successful transaction in the trailing 24h:
      // one row per (network, user), so repeat activity never inflates the
      // count.
      this.prisma.transaction.groupBy({
        by: ["network", "userId"],
        where: { ...networkFilter, status: "SUCCESS", createdAt: { gte: since } },
      }),
      this.readLedgerSafely(),
    ]);

    const tvlByAsset = await Promise.all(
      pools.map(async (pool) => {
        const amount = Math.max(0, pool._sum.stakeAmount ?? 0);
        // stakeAmount is stored as a token amount; convert to 7-decimal
        // atomic units for the wire contract.
        const amountAtomic = BigInt(Math.round(amount * 10_000_000));
        const fiatUsd = this.options.toFiat
          ? await this.options.toFiat("XLM", amountAtomic).catch(() => null)
          : null;
        return {
          asset: "XLM",
          amountAtomic: amountAtomic.toString(),
          fiatUsd,
        };
      }),
    );

    return {
      tvlByAsset,
      liveArenas,
      activePlayers24h: activePlayers.length,
      settledVolumeAtomic: BigInt(
        Math.round((stats._sum.yieldAccrued ?? 0) * 10_000_000),
      ).toString(),
      asOfLedger: ledger,
      generatedAt: now.toISOString(),
      stale: ledger === null,
      network,
    };
  }

  private async readLedgerSafely(): Promise<number | null> {
    if (!this.options.readLedger) return null;
    try {
      return await this.options.readLedger();
    } catch {
      // A failure to read the ledger must degrade the payload, never hide it.
      return null;
    }
  }
}

export function createNetworkStatsService(
  prisma: PrismaClient,
  options?: NetworkStatsOptions,
): NetworkStatsService {
  return new NetworkStatsService(prisma, options);
}

/**
 * SEP-40-compatible fiat price service (#1858).
 *
 * Reads prices from an on-chain oracle contract, caches them with a staleness
 * flag, and exposes helpers for embedding fiat equivalents in API responses.
 *
 * Cache TTL is based on fetch time (`fetchedAt`). Oracle time (`oracleTimestamp`)
 * is used only to flag stale readings. Concurrent misses for the same asset
 * share one in-flight source call.
 */

import { BoundedCache } from "../utils/boundedCache";

export interface PriceOracleSource {
  lastprice(assetCode: string): Promise<{ price: bigint; decimals: number; timestamp: number } | null>;
}

export interface CachedPrice {
  assetCode: string;
  priceUsd: number;
  decimals: number;
  computedAt: number;
  fetchedAt: number;
  oracleTimestamp: number;
  stale: boolean;
}

export interface PriceServiceOptions {
  ttlSeconds?: number;
  staleAfterSeconds?: number;
  redis?: {
    get(key: string): Promise<string | null>;
    set(key: string, value: string, ttlSeconds: number): Promise<void>;
  };
}

export interface PriceServiceMetrics {
  sourceCalls: Record<string, number>;
  cacheHits: number;
  cacheMisses: number;
}

const DEFAULT_TTL_SECONDS = 300;
const DEFAULT_STALE_AFTER_SECONDS = 600;

export class PriceService {
  private cache: BoundedCache<string, CachedPrice>;
  private inflight = new Map<string, Promise<CachedPrice | null>>();
  private readonly ttlSeconds: number;
  private readonly staleAfterSeconds: number;
  private readonly redis?: PriceServiceOptions["redis"];
  readonly metrics: PriceServiceMetrics = { sourceCalls: {}, cacheHits: 0, cacheMisses: 0 };

  constructor(
    private readonly source: PriceOracleSource,
    options: PriceServiceOptions = {},
  ) {
    this.ttlSeconds = options.ttlSeconds ?? DEFAULT_TTL_SECONDS;
    this.staleAfterSeconds = options.staleAfterSeconds ?? DEFAULT_STALE_AFTER_SECONDS;
    this.cache = new BoundedCache<string, CachedPrice>({
      maxEntries: 512,
      ttlMs: this.ttlSeconds * 1000,
      name: "price",
    });
    this.redis = options.redis;
  }

  private jitteredTtl(): number {
    const jitter = Math.floor(this.ttlSeconds * 0.1 * Math.random());
    return this.ttlSeconds + jitter;
  }

  private isFresh(entry: CachedPrice, now: number): boolean {
    return now - entry.fetchedAt < this.ttlSeconds;
  }

  private withStaleFlag(entry: CachedPrice, now: number): CachedPrice {
    return {
      ...entry,
      stale: now - entry.oracleTimestamp >= this.staleAfterSeconds,
    };
  }

  async getPrice(assetCode: string): Promise<CachedPrice | null> {
    const now = Math.floor(Date.now() / 1000);
    const cached = this.cache.get(assetCode);

    if (cached && this.isFresh(cached, now)) {
      this.metrics.cacheHits += 1;
      return this.withStaleFlag(cached, now);
    }

    if (this.redis) {
      try {
        const raw = await this.redis.get(`price:${assetCode}`);
        if (raw) {
          const shared = JSON.parse(raw) as CachedPrice;
          if (this.isFresh(shared, now)) {
            this.cache.set(assetCode, shared);
            this.metrics.cacheHits += 1;
            return this.withStaleFlag(shared, now);
          }
        }
      } catch {
        // Fall through to the source when Redis is unavailable.
      }
    }

    const pending = this.inflight.get(assetCode);
    if (pending) return pending;

    this.metrics.cacheMisses += 1;
    const fetchPromise = this.fetchAndStore(assetCode, cached, now).finally(() => {
      this.inflight.delete(assetCode);
    });
    this.inflight.set(assetCode, fetchPromise);
    return fetchPromise;
  }

  private async fetchAndStore(
    assetCode: string,
    cached: CachedPrice | undefined,
    now: number,
  ): Promise<CachedPrice | null> {
    this.metrics.sourceCalls[assetCode] = (this.metrics.sourceCalls[assetCode] ?? 0) + 1;
    try {
      const reading = await this.source.lastprice(assetCode);
      if (!reading) {
        if (cached) return this.withStaleFlag(cached, now);
        return null;
      }

      const divisor = 10 ** reading.decimals;
      const priceUsd = Number(reading.price) / divisor;
      const fetchedAt = Math.floor(Date.now() / 1000);
      const entry: CachedPrice = {
        assetCode,
        priceUsd,
        decimals: reading.decimals,
        computedAt: reading.timestamp,
        fetchedAt,
        oracleTimestamp: reading.timestamp,
        stale: fetchedAt - reading.timestamp >= this.staleAfterSeconds,
      };

      this.cache.set(assetCode, entry);
      if (this.redis) {
        try {
          await this.redis.set(`price:${assetCode}`, JSON.stringify(entry), this.jitteredTtl());
        } catch {
          // In-process cache still holds the reading.
        }
      }
      return entry;
    } catch {
      if (cached) {
        return { ...cached, stale: true };
      }
      return null;
    }
  }

  /**
   * Convert a raw minor-unit token amount to its USD fiat equivalent.
   * Returns null when the price is unavailable or stale.
   */
  async toFiat(
    assetCode: string,
    rawAmount: bigint,
    tokenDecimals: number,
  ): Promise<{ usd: number; stale: boolean } | null> {
    const price = await this.getPrice(assetCode);
    if (!price || price.stale) return null;

    const divisor = 10n ** BigInt(tokenDecimals);
    const whole = Number(rawAmount / divisor);
    const fraction = Number(rawAmount % divisor) / 10 ** tokenDecimals;
    const usd = (whole + fraction) * price.priceUsd;

    return { usd, stale: price.stale };
  }

  invalidate(assetCode: string): void {
    this.cache.delete(assetCode);
  }

  invalidateAll(): void {
    this.cache.clear();
  }
}


export interface BoundedCacheOptions {
  maxEntries: number;
  ttlMs: number;
  name?: string;
}

export interface BoundedCacheMetrics {
  hits: number;
  misses: number;
  invalidations: number;
  evictions: number;
  size: number;
}

interface CacheEntry<V> {
  value: V;
  expiresAt: number;
}

export class BoundedCache<K, V> {
  private readonly entries = new Map<K, CacheEntry<V>>();
  private readonly inflight = new Map<K, Promise<V>>();
  private hits = 0;
  private misses = 0;
  private invalidations = 0;
  private evictions = 0;

  constructor(private readonly options: BoundedCacheOptions) {
    if (!Number.isInteger(options.maxEntries) || options.maxEntries < 1) {
      throw new Error("BoundedCache maxEntries must be a positive integer");
    }
    if (!Number.isFinite(options.ttlMs) || options.ttlMs < 0) {
      throw new Error("BoundedCache ttlMs must be non-negative");
    }
  }

  get(key: K): V | undefined {
    const entry = this.entries.get(key);
    if (!entry) {
      this.misses++;
      return undefined;
    }
    if (entry.expiresAt <= Date.now()) {
      this.entries.delete(key);
      this.misses++;
      return undefined;
    }
    this.hits++;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  peek(key: K): V | undefined {
    const entry = this.entries.get(key);
    if (!entry || entry.expiresAt <= Date.now()) return undefined;
    return entry.value;
  }

  set(key: K, value: V, ttlMs = this.options.ttlMs): void {
    if (this.entries.has(key)) this.entries.delete(key);
    if (ttlMs === 0) {
      this.entries.set(key, { value, expiresAt: Number.MAX_SAFE_INTEGER });
    } else {
      this.entries.set(key, { value, expiresAt: Date.now() + ttlMs });
    }

    while (this.entries.size > this.options.maxEntries) {
      const oldest = this.entries.keys().next().value as K | undefined;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
      this.evictions++;
    }
  }

  async getOrLoad(key: K, loader: () => Promise<V>, ttlMs = this.options.ttlMs): Promise<V> {
    const cached = this.get(key);
    if (cached !== undefined) return cached;

    const existing = this.inflight.get(key);
    if (existing) return existing;

    const promise = loader().then((value) => {
      this.set(key, value, ttlMs);
      return value;
    }).finally(() => {
      this.inflight.delete(key);
    });
    this.inflight.set(key, promise);
    return promise;
  }

  delete(key: K): boolean {
    const deleted = this.entries.delete(key);
    if (deleted) this.invalidations++;
    return deleted;
  }

  deleteByPrefix(prefix: K extends string ? string : never): number {
    let deleted = 0;
    for (const key of this.entries.keys()) {
      if (typeof key === "string" && key.startsWith(prefix)) {
        if (this.entries.delete(key)) deleted++;
      }
    }
    this.invalidations += deleted;
    return deleted;
  }

  clear(): void {
    const size = this.entries.size;
    this.entries.clear();
    this.inflight.clear();
    this.invalidations += size;
  }

  entriesSnapshot(): Array<[K, V]> {
    const snapshot: Array<[K, V]> = [];
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt > Date.now()) snapshot.push([key, entry.value]);
    }
    return snapshot;
  }

  metrics(): BoundedCacheMetrics {
    return {
      hits: this.hits,
      misses: this.misses,
      invalidations: this.invalidations,
      evictions: this.evictions,
      size: this.entries.size,
    };
  }
}

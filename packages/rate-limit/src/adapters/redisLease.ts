import type IORedis from "ioredis";

/** One concurrency budget: at most `limit` live leases under `key`. */
export interface LeaseScope {
  key: string;
  limit: number;
}

export type LeaseAcquireResult =
  | { acquired: true }
  /** Index into `scopes` of the first budget that is full. */
  | { acquired: false; fullScope: number };

/*
 * Each key is a ZSET of lease ids scored by expiry (ms). Scores use the Redis
 * clock, so replicas with skewed clocks agree on what has expired.
 */

/** KEYS: scopes. ARGV: lease id, ttl ms, then one limit per key. */
const ACQUIRE_SCRIPT = `
local time = redis.call('TIME')
local now = time[1] * 1000 + math.floor(time[2] / 1000)
for i, key in ipairs(KEYS) do
  redis.call('ZREMRANGEBYSCORE', key, '-inf', now)
  if redis.call('ZCARD', key) >= tonumber(ARGV[i + 2]) then
    return i
  end
end
for _, key in ipairs(KEYS) do
  redis.call('ZADD', key, now + ARGV[2], ARGV[1])
  redis.call('PEXPIRE', key, ARGV[2])
end
return 0
`;

/**
 * Adds the lease back if it is gone: the connection it stands for is still
 * open, for example after a Redis restart.
 */
const RENEW_SCRIPT = `
local time = redis.call('TIME')
local now = time[1] * 1000 + math.floor(time[2] / 1000)
for _, key in ipairs(KEYS) do
  redis.call('ZADD', key, now + ARGV[2], ARGV[1])
  redis.call('PEXPIRE', key, ARGV[2])
end
return 0
`;

/**
 * Concurrency limiter shared by every process on the same Redis. A holder
 * must renew its lease within `ttlMs`; a crashed one frees its slots when the
 * lease expires.
 */
export class RedisLeaseLimiter {
  constructor(
    private readonly redis: Pick<IORedis, "eval" | "multi">,
    private readonly ttlMs: number,
  ) {}

  /** Take one slot in every scope, or in none of them. */
  async acquire(leaseId: string, scopes: readonly LeaseScope[]): Promise<LeaseAcquireResult> {
    const full = Number(
      await this.redis.eval(
        ACQUIRE_SCRIPT,
        scopes.length,
        ...scopes.map((scope) => scope.key),
        leaseId,
        this.ttlMs,
        ...scopes.map((scope) => scope.limit),
      ),
    );
    return full === 0 ? { acquired: true } : { acquired: false, fullScope: full - 1 };
  }

  async renew(leaseId: string, keys: readonly string[]): Promise<void> {
    await this.redis.eval(RENEW_SCRIPT, keys.length, ...keys, leaseId, this.ttlMs);
  }

  async release(leaseId: string, keys: readonly string[]): Promise<void> {
    const transaction = this.redis.multi();
    for (const key of keys) transaction.zrem(key, leaseId);
    await transaction.exec();
  }
}

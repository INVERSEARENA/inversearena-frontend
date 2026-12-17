import type Redis from "ioredis";
import { redis as defaultRedis } from "./redisClient";

/**
 * Cluster-wide store for fee-sponsorship eligibility tokens (#1883).
 *
 * Keys, all with a TTL:
 *   fee:eligibility:token:{tokenId}             hash, the token
 *   fee:eligibility:idem:{winner}:{type}:{tx}   the tokenId issued for that tuple
 *   fee:eligibility:winner:{winner}             sorted set of tokenIds by expiry
 *
 * Issue and consume are single Lua scripts, so each is atomic for every replica
 * sharing the Redis. Expiry is judged by the Redis clock inside those scripts,
 * never by a replica's, so skew between replicas cannot matter.
 *
 * A token's keys outlive its validity by `EXPIRED_RETENTION_MS`, so a late
 * consume is reported as expired rather than not found.
 */

export interface EligibilityRecord {
  tokenId: string;
  winnerId: string;
  transactionType: string;
  transactionId: string | null;
  status: "PENDING" | "CONSUMED" | "EXPIRED";
  issuedAtMs: number;
  expiresAtMs: number;
  consumedAtMs: number | null;
}

export interface IssueInput {
  tokenId: string;
  winnerId: string;
  transactionType: string;
  transactionId: string | null;
  ttlMs: number;
}

export type ConsumeOutcome =
  | { outcome: "consumed"; record: EligibilityRecord }
  /** `first` is true for the one call that moved the token to EXPIRED. */
  | { outcome: "expired"; first: boolean }
  | { outcome: "already_consumed" }
  | { outcome: "not_found" };

export interface FeeEligibilityStore {
  issue(input: IssueInput): Promise<{ record: EligibilityRecord; created: boolean }>;
  consume(tokenId: string, attemptId: string): Promise<ConsumeOutcome>;
  get(tokenId: string): Promise<EligibilityRecord | null>;
  listPending(winnerId: string): Promise<EligibilityRecord[]>;
}

export const EXPIRED_RETENTION_MS = 24 * 60 * 60 * 1000;

const NOW_MS = `
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
`;

// KEYS: token key, idempotency key, winner set
// ARGV: tokenId, winnerId, transactionType, transactionId ('' = none), ttlMs,
//       retentionMs, token key prefix (to reach the previously issued token)
// Returns {created, HGETALL of the live token}.
const ISSUE_SCRIPT = `${NOW_MS}
local prior = redis.call('GET', KEYS[2])
if prior then
  local priorKey = ARGV[7] .. prior
  local state = redis.call('HMGET', priorKey, 'status', 'expiresAtMs')
  if state[1] == 'CONSUMED' or (state[1] == 'PENDING' and now < tonumber(state[2])) then
    return {0, redis.call('HGETALL', priorKey)}
  end
end

local expiresAt = now + tonumber(ARGV[5])
local keyTtl = tonumber(ARGV[5]) + tonumber(ARGV[6])
redis.call('HSET', KEYS[1], 'tokenId', ARGV[1], 'winnerId', ARGV[2], 'transactionType', ARGV[3],
  'transactionId', ARGV[4], 'status', 'PENDING', 'issuedAtMs', now, 'expiresAtMs', expiresAt)
redis.call('PEXPIRE', KEYS[1], keyTtl)
redis.call('SET', KEYS[2], ARGV[1], 'PX', keyTtl)
redis.call('ZREMRANGEBYSCORE', KEYS[3], '-inf', now)
redis.call('ZADD', KEYS[3], expiresAt, ARGV[1])
redis.call('PEXPIRE', KEYS[3], keyTtl)
return {1, redis.call('HGETALL', KEYS[1])}
`;

// KEYS: token key. ARGV: attemptId.
// A connection lost mid-call makes ioredis resend the script. The attempt id
// lets that resend see its own success instead of "already consumed".
const CONSUME_SCRIPT = `${NOW_MS}
local state = redis.call('HMGET', KEYS[1], 'status', 'expiresAtMs', 'consumedBy')
if not state[1] then return {'not_found'} end
if state[1] == 'CONSUMED' then
  if state[3] == ARGV[1] then return {'consumed', redis.call('HGETALL', KEYS[1])} end
  return {'already_consumed'}
end
if state[1] == 'EXPIRED' then return {'expired', 0} end
if now >= tonumber(state[2]) then
  redis.call('HSET', KEYS[1], 'status', 'EXPIRED')
  return {'expired', 1}
end
redis.call('HSET', KEYS[1], 'status', 'CONSUMED', 'consumedAtMs', now, 'consumedBy', ARGV[1])
return {'consumed', redis.call('HGETALL', KEYS[1])}
`;

function toRecord(hash: Record<string, string>): EligibilityRecord {
  return {
    tokenId: hash.tokenId ?? "",
    winnerId: hash.winnerId ?? "",
    transactionType: hash.transactionType ?? "",
    transactionId: hash.transactionId || null,
    status: hash.status as EligibilityRecord["status"],
    issuedAtMs: Number(hash.issuedAtMs),
    expiresAtMs: Number(hash.expiresAtMs),
    consumedAtMs: hash.consumedAtMs ? Number(hash.consumedAtMs) : null,
  };
}

/** Scripts return HGETALL as a flat [field, value, ...] array. */
function fromFlat(flat: string[]): EligibilityRecord {
  const hash: Record<string, string> = {};
  for (let i = 0; i + 1 < flat.length; i += 2) hash[flat[i] as string] = flat[i + 1] as string;
  return toRecord(hash);
}

export class RedisFeeEligibilityStore implements FeeEligibilityStore {
  constructor(
    private readonly client: Redis = defaultRedis,
    private readonly prefix = "fee:eligibility:",
  ) {}

  private tokenKey(tokenId: string): string {
    return `${this.prefix}token:${tokenId}`;
  }

  private winnerKey(winnerId: string): string {
    return `${this.prefix}winner:${winnerId}`;
  }

  async issue(input: IssueInput): Promise<{ record: EligibilityRecord; created: boolean }> {
    const { tokenId, winnerId, transactionType, transactionId, ttlMs } = input;
    // Encoded so that a ':' inside an id cannot make two tuples collide.
    const tuple = [winnerId, transactionType, transactionId ?? ""].map(encodeURIComponent).join(":");
    const [created, flat] = (await this.client.eval(
      ISSUE_SCRIPT,
      3,
      this.tokenKey(tokenId),
      `${this.prefix}idem:${tuple}`,
      this.winnerKey(winnerId),
      tokenId,
      winnerId,
      transactionType,
      transactionId ?? "",
      String(ttlMs),
      String(EXPIRED_RETENTION_MS),
      this.tokenKey(""),
    )) as [number, string[]];
    return { record: fromFlat(flat), created: created === 1 };
  }

  async consume(tokenId: string, attemptId: string): Promise<ConsumeOutcome> {
    const [outcome, detail] = (await this.client.eval(
      CONSUME_SCRIPT,
      1,
      this.tokenKey(tokenId),
      attemptId,
    )) as [ConsumeOutcome["outcome"], (number | string[])?];
    if (outcome === "consumed") return { outcome, record: fromFlat(detail as string[]) };
    if (outcome === "expired") return { outcome, first: detail === 1 };
    return { outcome };
  }

  async get(tokenId: string): Promise<EligibilityRecord | null> {
    const hash = await this.client.hgetall(this.tokenKey(tokenId));
    return hash.status ? toRecord(hash) : null;
  }

  /** For display only: validity is decided again, by Redis, on consume. */
  async listPending(winnerId: string): Promise<EligibilityRecord[]> {
    const now = Date.now();
    const tokenIds = await this.client.zrangebyscore(this.winnerKey(winnerId), `(${now}`, "+inf");
    const records = await Promise.all(tokenIds.map((tokenId) => this.get(tokenId)));
    return records.filter(
      (record): record is EligibilityRecord => record?.status === "PENDING" && record.expiresAtMs > now,
    );
  }
}

export const feeEligibilityStore = new RedisFeeEligibilityStore();

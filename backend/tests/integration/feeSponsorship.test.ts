/**
 * Single-use fee-sponsorship tokens across replicas (#1883), against a real
 * Redis and Postgres. Each "replica" is a service with its own connection.
 */
import { randomUUID } from "node:crypto";
import Redis from "ioredis";
import { EXPIRED_RETENTION_MS, RedisFeeEligibilityStore } from "../../src/cache/feeEligibilityStore";
import { prisma } from "../../src/db/prisma";
import {
  EligibilityConsumedError,
  EligibilityExpiredError,
  EligibilityNotFoundError,
  FeeSponsorshipService,
} from "../../src/services/feeSponsorshipService";

const REDIS_URL = process.env.REDIS_URL || "redis://localhost:6379";
const TTL_MS = 60_000;

describe("fee sponsorship across replicas", () => {
  const prefix = `test:fee:${randomUUID()}:`;
  const clients = [new Redis(REDIS_URL), new Redis(REDIS_URL)] as const;
  const stores = clients.map((client) => new RedisFeeEligibilityStore(client, prefix));
  const replica = (index: number, ttlMs = TTL_MS) => new FeeSponsorshipService(stores[index], prisma, ttlMs);
  const a = replica(0);
  const b = replica(1);
  // Unique per run, so audit rows can be removed afterwards.
  const run = randomUUID();
  const winner = (name: string) => `${run}:${name}`;

  afterAll(async () => {
    const keys = await clients[0].keys(`${prefix}*`);
    if (keys.length > 0) await clients[0].del(...keys);
    await prisma.feeSponsorshipAudit.deleteMany({ where: { winnerId: { startsWith: run } } });
    clients.forEach((client) => client.disconnect());
  });

  it("lets exactly one of many concurrent consumers win", async () => {
    for (let round = 0; round < 10; round++) {
      const { tokenId } = await a.issueEligibility(winner("race"), "payout", `payout-${round}`);
      const results = await Promise.allSettled(
        Array.from({ length: 20 }, (_, i) => (i % 2 ? a : b).consumeEligibility(tokenId)),
      );
      const rejected = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
      expect(rejected).toHaveLength(19);
      expect(rejected.every((r) => r.reason instanceof EligibilityConsumedError)).toBe(true);
      expect(await prisma.feeSponsorshipAudit.findUnique({ where: { tokenId } })).toMatchObject({ status: "CONSUMED" });
    }
  });

  it("issues one token for concurrent requests on different replicas", async () => {
    const tokens = await Promise.all(
      Array.from({ length: 20 }, (_, i) => (i % 2 ? a : b).issueEligibility(winner("idem"), "join", "arena-1")),
    );
    expect(new Set(tokens.map((t) => t.tokenId)).size).toBe(1);
    expect(await prisma.feeSponsorshipAudit.count({ where: { winnerId: winner("idem") } })).toBe(1);

    // A different type, transaction or winner is a different token.
    const others = await Promise.all([
      a.issueEligibility(winner("idem"), "commit", "arena-1"),
      a.issueEligibility(winner("idem"), "join", "arena-2"),
      a.issueEligibility(winner("idem"), "join"),
      a.issueEligibility(winner("idem2"), "join", "arena-1"),
    ]);
    expect(new Set([...others, tokens[0]!].map((t) => t.tokenId)).size).toBe(5);
  });

  it("keeps ids containing separators apart", async () => {
    const first = await a.issueEligibility(winner("x"), "join", "join:y");
    const second = await a.issueEligibility(winner("x:join"), "join", "y");
    expect(first.tokenId).not.toBe(second.tokenId);
  });

  it("returns the consumed token instead of a new one, with or without Redis", async () => {
    const { tokenId } = await a.issueEligibility(winner("spent"), "payout", "p");
    await b.consumeEligibility(tokenId);
    expect(await a.issueEligibility(winner("spent"), "payout", "p")).toMatchObject({ tokenId, status: "CONSUMED" });

    await clients[0].del(`${prefix}token:${tokenId}`);
    expect(await a.issueEligibility(winner("spent"), "payout", "p")).toMatchObject({ tokenId, status: "CONSUMED" });
    await expect(b.consumeEligibility(tokenId)).rejects.toThrow(EligibilityConsumedError);
  });

  it("rejects a repeat after a failover loses the consume", async () => {
    const { tokenId } = await a.issueEligibility(winner("failover"), "payout", "p");
    const key = `${prefix}token:${tokenId}`;
    const beforeConsume = (await clients[0].dumpBuffer(key)) as Buffer;
    await a.consumeEligibility(tokenId);
    // The promoted replica had not received the consume yet.
    await clients[0].restore(key, 0, beforeConsume, "REPLACE");
    await expect(b.consumeEligibility(tokenId)).rejects.toThrow(EligibilityConsumedError);
  });

  it("recognizes a resent consume as the same attempt", async () => {
    const { tokenId } = await a.issueEligibility(winner("resend"), "payout", "p");
    expect((await stores[0]!.consume(tokenId, "attempt-1")).outcome).toBe("consumed");
    expect((await stores[1]!.consume(tokenId, "attempt-1")).outcome).toBe("consumed");
    expect((await stores[1]!.consume(tokenId, "attempt-2")).outcome).toBe("already_consumed");
  });

  it("expires by the Redis clock, then allows a replacement", async () => {
    const short = replica(0, 50);
    const { tokenId } = await short.issueEligibility(winner("late"), "payout", "p");
    await new Promise((done) => setTimeout(done, 100));
    await expect(b.consumeEligibility(tokenId)).rejects.toThrow(EligibilityExpiredError);
    await expect(a.consumeEligibility(tokenId)).rejects.toThrow(EligibilityExpiredError);
    expect(await b.listPendingForWinner(winner("late"))).toEqual([]);

    const next = await b.issueEligibility(winner("late"), "payout", "p");
    expect(next.tokenId).not.toBe(tokenId);
    expect((await a.consumeEligibility(next.tokenId)).status).toBe("CONSUMED");
  });

  it("ignores replica clock skew", async () => {
    const { tokenId } = await a.issueEligibility(winner("skew"), "payout", "p");
    const clock = jest.spyOn(Date, "now").mockReturnValue(Date.now() + 10 * TTL_MS);
    try {
      expect((await stores[1]!.consume(tokenId, "skewed")).outcome).toBe("consumed");
    } finally {
      clock.mockRestore();
    }
  });

  it("puts a TTL on every key", async () => {
    await a.issueEligibility(winner("ttl"), "payout", "p");
    const keys = await clients[0].keys(`${prefix}*`);
    // The failover test restores one key without its TTL.
    const ttls = await Promise.all(
      keys.filter((key) => key.includes("ttl")).map((key) => clients[0].pttl(key)),
    );
    expect(ttls.length).toBe(2); // idempotency key and winner set
    const { tokenId } = await a.issueEligibility(winner("ttl"), "payout", "p");
    ttls.push(await clients[0].pttl(`${prefix}token:${tokenId}`));
    for (const ttl of ttls) {
      expect(ttl).toBeGreaterThan(TTL_MS);
      expect(ttl).toBeLessThanOrEqual(TTL_MS + EXPIRED_RETENTION_MS);
    }
  });

  it("lists only a winner's pending tokens", async () => {
    const { tokenId } = await a.issueEligibility(winner("list"), "payout", "p1");
    await a.issueEligibility(winner("list"), "payout", "p2");
    await a.consumeEligibility(tokenId);
    const pending = await b.listPendingForWinner(winner("list"));
    expect(pending.map((t) => t.payoutId)).toEqual(["p2"]);
    expect(await b.listPendingForWinner(winner("nobody"))).toEqual([]);
  });

  it("reports an unknown token as not found", async () => {
    await expect(a.consumeEligibility(`fse_${randomUUID()}`)).rejects.toThrow(EligibilityNotFoundError);
    expect(await a.getEligibility("fse_unknown")).toBeNull();
  });
});

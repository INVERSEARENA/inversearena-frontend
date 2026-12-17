/**
 * Fee Sponsorship Service — unit tests (#1413, #1883)
 *
 * Covers the service's own logic: error mapping, metrics, and the Postgres
 * audit row as a backstop. Atomicity and expiry live in the Redis scripts and
 * are covered by tests/integration/feeSponsorship.test.ts.
 */

jest.mock("../../src/cache/redisClient", () => ({ redis: {} }));
jest.mock("../../src/db/prisma", () => ({ prisma: {} }));

import { Prisma } from "@prisma/client";
import type { ConsumeOutcome, EligibilityRecord, IssueInput } from "../../src/cache/feeEligibilityStore";
import {
  EligibilityConsumedError,
  EligibilityExpiredError,
  EligibilityNotFoundError,
  FeeSponsorshipService,
} from "../../src/services/feeSponsorshipService";
import {
  feeEligibilityConsumedTotal,
  feeEligibilityDoubleConsumeRejectedTotal,
  feeEligibilityExpiredTotal,
  feeEligibilityIssuedTotal,
} from "../../src/utils/metrics";

const HOUR = 60 * 60 * 1000;

function record(overrides: Partial<EligibilityRecord> = {}): EligibilityRecord {
  const now = Date.now();
  return {
    tokenId: "fse_1",
    winnerId: "winner-1",
    transactionType: "payout",
    transactionId: "payout-1",
    status: "PENDING",
    issuedAtMs: now,
    expiresAtMs: now + HOUR,
    consumedAtMs: null,
    ...overrides,
  };
}
const consumed = () => record({ status: "CONSUMED", consumedAtMs: Date.now() });
const auditRow = (overrides = {}) => ({
  tokenId: "fse_1",
  winnerId: "winner-1",
  transactionType: "payout",
  transactionId: "payout-1",
  status: "PENDING",
  issuedAt: new Date(),
  expiresAt: new Date(Date.now() + HOUR),
  consumedAt: null,
  ...overrides,
});
const uniqueViolation = () =>
  new Prisma.PrismaClientKnownRequestError("duplicate", { code: "P2002", clientVersion: "test" });

describe("FeeSponsorshipService", () => {
  const store = { issue: jest.fn(), consume: jest.fn(), get: jest.fn(), listPending: jest.fn() };
  const audit = { findFirst: jest.fn(), findUnique: jest.fn(), create: jest.fn(), updateMany: jest.fn() };
  const svc = new FeeSponsorshipService(store, { feeSponsorshipAudit: audit } as never, HOUR);
  const consumeReturns = (outcome: ConsumeOutcome) => store.consume.mockResolvedValue(outcome);
  const count = async (metric: typeof feeEligibilityIssuedTotal) => (await metric.get()).values[0]?.value ?? 0;

  beforeEach(() => {
    jest.resetAllMocks();
    feeEligibilityIssuedTotal.reset();
    feeEligibilityConsumedTotal.reset();
    feeEligibilityExpiredTotal.reset();
    feeEligibilityDoubleConsumeRejectedTotal.reset();
    audit.findFirst.mockResolvedValue(null);
    audit.findUnique.mockResolvedValue(null);
    audit.updateMany.mockResolvedValue({ count: 1 });
    store.issue.mockImplementation(async (input: IssueInput) => ({
      created: true,
      record: record({ ...input, expiresAtMs: Date.now() + input.ttlMs }),
    }));
  });

  describe("issueEligibility", () => {
    it("returns a PENDING token with an unguessable id and records it", async () => {
      const token = await svc.issueEligibility("winner-1", "payout", "payout-1");
      expect(token).toMatchObject({ status: "PENDING", payoutId: "payout-1", winnerId: "winner-1", consumedAt: null });
      expect(token.tokenId).toMatch(/^fse_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      expect(new Date(token.expiresAt).getTime()).toBeGreaterThan(Date.now());
      expect(audit.create.mock.calls[0][0].data).toMatchObject({ tokenId: token.tokenId, status: "PENDING" });
      expect(await count(feeEligibilityIssuedTotal)).toBe(1);
    });

    it("names the arena, not a payout, for gameplay transactions", async () => {
      const token = await svc.issueEligibility("winner-1", "join", "arena-1");
      expect(token.arenaId).toBe("arena-1");
      expect(token.payoutId).toBeUndefined();
    });

    it("returns the existing token without counting or recording it again", async () => {
      store.issue.mockResolvedValue({ created: false, record: record() });
      expect((await svc.issueEligibility("winner-1", "payout", "payout-1")).tokenId).toBe("fse_1");
      expect(audit.create).not.toHaveBeenCalled();
      expect(await count(feeEligibilityIssuedTotal)).toBe(0);
    });

    it("never re-issues for a consumed transaction, even after Redis dropped its keys", async () => {
      audit.findFirst.mockResolvedValue(auditRow({ status: "CONSUMED", consumedAt: new Date() }));
      const token = await svc.issueEligibility("winner-1", "payout", "payout-1");
      expect(token).toMatchObject({ tokenId: "fse_1", status: "CONSUMED" });
      expect(store.issue).not.toHaveBeenCalled();
    });

    it("fails when prior consumption cannot be checked", async () => {
      audit.findFirst.mockRejectedValue(new Error("postgres down"));
      await expect(svc.issueEligibility("winner-1", "payout", "payout-1")).rejects.toThrow("postgres down");
      expect(store.issue).not.toHaveBeenCalled();
    });
  });

  describe("consumeEligibility", () => {
    it("returns the CONSUMED token and records it", async () => {
      consumeReturns({ outcome: "consumed", record: consumed() });
      const token = await svc.consumeEligibility("fse_1");
      expect(token.status).toBe("CONSUMED");
      expect(token.consumedAt).toBeTruthy();
      expect(audit.updateMany.mock.calls[0][0].where).toEqual({ tokenId: "fse_1", status: { not: "CONSUMED" } });
      expect(await count(feeEligibilityConsumedTotal)).toBe(1);
    });

    it("throws EligibilityConsumedError on a second consume", async () => {
      consumeReturns({ outcome: "already_consumed" });
      await expect(svc.consumeEligibility("fse_1")).rejects.toThrow(EligibilityConsumedError);
      expect(await count(feeEligibilityDoubleConsumeRejectedTotal)).toBe(1);
      expect(await count(feeEligibilityConsumedTotal)).toBe(0);
    });

    it("rejects a repeat that Redis forgot in a failover", async () => {
      consumeReturns({ outcome: "consumed", record: consumed() });
      audit.updateMany.mockResolvedValue({ count: 0 });
      audit.create.mockRejectedValue(uniqueViolation());
      await expect(svc.consumeEligibility("fse_1")).rejects.toThrow(EligibilityConsumedError);
      expect(await count(feeEligibilityDoubleConsumeRejectedTotal)).toBe(1);
      expect(await count(feeEligibilityConsumedTotal)).toBe(0);
    });

    it("creates the audit row when the write at issue time was missed", async () => {
      consumeReturns({ outcome: "consumed", record: consumed() });
      audit.updateMany.mockResolvedValue({ count: 0 });
      await svc.consumeEligibility("fse_1");
      expect(audit.create.mock.calls[0][0].data).toMatchObject({ tokenId: "fse_1", status: "CONSUMED" });
    });

    it("keeps the Redis decision when Postgres is unavailable", async () => {
      consumeReturns({ outcome: "consumed", record: consumed() });
      audit.updateMany.mockRejectedValue(new Error("postgres down"));
      expect((await svc.consumeEligibility("fse_1")).status).toBe("CONSUMED");
    });

    it("sponsors nothing when Redis is unavailable", async () => {
      store.consume.mockRejectedValue(new Error("redis down"));
      await expect(svc.consumeEligibility("fse_1")).rejects.toThrow("redis down");
      expect(audit.updateMany).not.toHaveBeenCalled();
    });

    it("throws EligibilityExpiredError and counts each expiry once", async () => {
      consumeReturns({ outcome: "expired", first: true });
      await expect(svc.consumeEligibility("fse_1")).rejects.toThrow(EligibilityExpiredError);
      consumeReturns({ outcome: "expired", first: false });
      await expect(svc.consumeEligibility("fse_1")).rejects.toThrow(EligibilityExpiredError);
      expect(await count(feeEligibilityExpiredTotal)).toBe(1);
    });

    it.each([
      ["no row", null, EligibilityNotFoundError],
      ["a live row", auditRow(), EligibilityNotFoundError],
      ["a consumed row", auditRow({ status: "CONSUMED" }), EligibilityConsumedError],
      ["an elapsed row", auditRow({ expiresAt: new Date(0) }), EligibilityExpiredError],
    ])("explains a token missing from Redis using %s", async (_name, row, error) => {
      consumeReturns({ outcome: "not_found" });
      audit.findUnique.mockResolvedValue(row);
      await expect(svc.consumeEligibility("fse_1")).rejects.toThrow(error);
    });
  });

  it("getEligibility returns null for an unknown id and EXPIRED once elapsed", async () => {
    store.get.mockResolvedValue(null);
    expect(await svc.getEligibility("nope")).toBeNull();
    store.get.mockResolvedValue(record({ expiresAtMs: Date.now() - 1 }));
    expect((await svc.getEligibility("fse_1"))?.status).toBe("EXPIRED");
  });
});

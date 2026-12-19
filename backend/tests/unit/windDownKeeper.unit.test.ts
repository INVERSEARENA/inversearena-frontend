const mockFindArenas = jest.fn();
const mockWindDown = jest.fn();
jest.mock("../../src/services/registryLifecycle", () => ({
  findArenasToWindDown: (...a: unknown[]) => mockFindArenas(...a),
  windDownArenas: (...a: unknown[]) => mockWindDown(...a),
}));
const mockReadPlayers = jest.fn();
jest.mock("../../src/services/chain", () => ({
  getChainReaders: () => ({ arena: { readPlayers: mockReadPlayers, getPoolConfig: jest.fn().mockResolvedValue({ entryFee: 100n }) } }),
}));
const mockSchedule = jest.fn().mockResolvedValue(undefined);
jest.mock("../../src/services/pushService", () => ({
  PushService: jest.fn().mockImplementation(() => ({ scheduleRoundPhasePushes: mockSchedule })),
}));
jest.mock("../../src/services/notificationPreferencesService", () => ({ NotificationPreferencesService: jest.fn() }));

import { WindDownStatus } from "@prisma/client";
import { WindDownKeeper } from "../../src/services/windDownKeeper";
import { createWindDownRefundClaimSource } from "../../src/services/claimInboxSources";

const candidate = { arenaId: "A1", disabled: [{ kind: "vault", address: "V", reason: "r" }] };

function makePrisma(existing: Array<{ arenaId: string; status: WindDownStatus; updatedAt: Date }> = []) {
  return {
    arenaWindDown: {
      findMany: jest.fn().mockResolvedValue(existing),
      upsert: jest.fn().mockResolvedValue(undefined),
      findUnique: jest.fn(),
    },
    user: { findMany: jest.fn().mockResolvedValue([{ id: "u1" }]) },
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockReadPlayers.mockResolvedValue({ outcome: "verified", value: ["GP1"] });
});

describe("WindDownKeeper", () => {
  it("does nothing when no arena is affected", async () => {
    mockFindArenas.mockResolvedValue({ affected: [], exposure: [] });
    const prisma = makePrisma();
    expect(await new WindDownKeeper(prisma as never, jest.fn()).runOnce()).toEqual([]);
    expect(prisma.arenaWindDown.upsert).not.toHaveBeenCalled();
  });

  it("submits, records progress and notifies players", async () => {
    mockFindArenas.mockResolvedValue({ affected: [candidate], exposure: [] });
    mockWindDown.mockImplementation(async (list: typeof candidate[], submit: (id: string) => Promise<void>) => {
      for (const c of list) await submit(c.arenaId);
      return list.map((c) => ({ ...c, outcome: "submitted" }));
    });
    const submit = jest.fn().mockResolvedValue("HASH");
    const prisma = makePrisma();
    await new WindDownKeeper(prisma as never, submit).runOnce();
    expect(submit).toHaveBeenCalledWith("A1");
    expect(prisma.arenaWindDown.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ create: expect.objectContaining({ arenaId: "A1", status: WindDownStatus.submitted, txHash: "HASH" }) }),
    );
    expect(mockSchedule).toHaveBeenCalledWith(expect.objectContaining({ arenaId: "A1", type: "refund-available", userIds: ["u1"] }));
  });

  it("records a failure without notifying, and retries it next scan", async () => {
    mockFindArenas.mockResolvedValue({ affected: [candidate], exposure: [] });
    mockWindDown.mockResolvedValue([{ ...candidate, outcome: "failed", error: "boom" }]);
    const prisma = makePrisma([{ arenaId: "A1", status: WindDownStatus.failed, updatedAt: new Date() }]);
    await new WindDownKeeper(prisma as never, jest.fn()).runOnce();
    expect(mockWindDown.mock.calls[0][0]).toHaveLength(1);
    expect(prisma.arenaWindDown.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ update: expect.objectContaining({ status: WindDownStatus.failed, lastError: "boom" }) }),
    );
    expect(mockSchedule).not.toHaveBeenCalled();
  });

  it("skips an arena submitted within the resubmit window", async () => {
    mockFindArenas.mockResolvedValue({ affected: [candidate], exposure: [] });
    mockWindDown.mockResolvedValue([]);
    const now = Date.now();
    const prisma = makePrisma([{ arenaId: "A1", status: WindDownStatus.submitted, updatedAt: new Date(now - 1000) }]);
    await new WindDownKeeper(prisma as never, jest.fn(), () => now).runOnce();
    expect(mockWindDown.mock.calls[0][0]).toEqual([]);
  });

  it("pages the console list with a cursor", async () => {
    const prisma = makePrisma();
    prisma.arenaWindDown.findMany.mockResolvedValue([{ arenaId: "a" }, { arenaId: "b" }, { arenaId: "c" }]);
    const page = await new WindDownKeeper(prisma as never).list(2);
    expect(page.items.map((i) => i.arenaId)).toEqual(["a", "b"]);
    expect(page.nextCursor).toBe("b");
  });
});

describe("createWindDownRefundClaimSource", () => {
  it("lists a refund only for a wallet on the arena roster", async () => {
    const prisma = { arenaWindDown: { findMany: jest.fn().mockResolvedValue([{ arenaId: "A1", updatedAt: new Date(), txHash: "H" }]) } };
    const source = createWindDownRefundClaimSource(prisma as never);
    expect(await source("GP1")).toEqual([expect.objectContaining({ arenaId: "A1", refundAmountStroops: "100", recoveryStatus: "refundable" })]);
    expect(await source("GOTHER")).toEqual([]);
  });
});

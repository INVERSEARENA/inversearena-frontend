/**
 * Service methods that replaced direct Prisma access in route modules (#1976).
 */
const mockSharedClient = { shared: true };
jest.mock("../../src/db/prisma", () => ({ prisma: mockSharedClient }));
jest.mock("../../src/config/network", () => ({ getConfiguredNetwork: () => "TEST_NETWORK" }));

import type { PrismaClient } from "@prisma/client";
import { ArenaRepository } from "../../src/services/arenaRepository";
import { bindPrisma, withPrisma } from "../../src/services/boundServices";
import { PoolService } from "../../src/services/poolService";
import { InvitationService } from "../../src/services/invitationService";

const asPrisma = (stub: unknown) => stub as PrismaClient;

describe("ArenaRepository", () => {
  it("scopes lookups to the configured network", async () => {
    const findFirst = jest.fn().mockResolvedValue({ id: "A" });
    const repo = new ArenaRepository(asPrisma({ arena: { findFirst } }));

    await expect(repo.exists("A")).resolves.toBe(true);
    expect(findFirst).toHaveBeenCalledWith({
      where: { id: "A", network: "TEST_NETWORK" },
      select: { id: true },
    });
  });

  it("reports a missing arena", async () => {
    const repo = new ArenaRepository(asPrisma({ arena: { findFirst: jest.fn().mockResolvedValue(null) } }));
    await expect(repo.exists("A")).resolves.toBe(false);
    await expect(repo.findCreator("A")).resolves.toBeNull();
  });

  it("returns the creator wallet", async () => {
    const repo = new ArenaRepository(
      asPrisma({ arena: { findFirst: jest.fn().mockResolvedValue({ createdBy: "GCREATOR" }) } }),
    );
    await expect(repo.findCreator("A")).resolves.toBe("GCREATOR");
  });
});

describe("PoolService", () => {
  it("creates a pool", async () => {
    const create = jest.fn().mockResolvedValue({ id: "p1" });
    const service = new PoolService(asPrisma({ pool: { create } }));

    await service.createPool("A", 25);
    expect(create).toHaveBeenCalledWith({ data: { arenaId: "A", stakeAmount: 25 } });
  });

  it("maps a missing pool to null", async () => {
    const service = new PoolService(asPrisma({ pool: { findUnique: jest.fn().mockResolvedValue(null) } }));
    await expect(service.findArenaId("p1")).resolves.toBeNull();
  });

  it("fetches limit + 1 eliminations from the start with an empty cursor", async () => {
    const findMany = jest.fn().mockResolvedValue([]);
    const service = new PoolService(asPrisma({ eliminationLog: { findMany } }));

    await service.listEliminations("A", { mode: "empty" }, 25);
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { round: { arenaId: "A" } }, take: 26 }),
    );
    expect(findMany.mock.calls[0][0]).not.toHaveProperty("skip");
  });

  it("seeks past a keyset cursor", async () => {
    const findMany = jest.fn().mockResolvedValue([]);
    const service = new PoolService(asPrisma({ eliminationLog: { findMany } }));
    const at = "2026-01-02T03:04:05.000Z";

    await service.listEliminations(
      "A",
      { mode: "keyset", cursor: { v: 1, sortValues: { eliminatedAt: at }, id: "e9" } },
      10,
    );
    expect(findMany.mock.calls[0][0].where).toEqual({
      round: { arenaId: "A" },
      OR: [
        { eliminatedAt: { lt: new Date(at) } },
        { eliminatedAt: new Date(at), id: { lt: "e9" } },
      ],
    });
  });

  it("applies the offset of a legacy cursor", async () => {
    const findMany = jest.fn().mockResolvedValue([]);
    const service = new PoolService(asPrisma({ eliminationLog: { findMany } }));

    await service.listEliminations("A", { mode: "legacy", offset: 50 }, 10);
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ skip: 50, take: 11 }));
  });
});

describe("InvitationService.saveInvitation", () => {
  it("stores the code lower-cased and leaves createdAt to the database", async () => {
    const create = jest.fn().mockResolvedValue({});
    const service = new InvitationService(asPrisma({ invitation: { create } }));
    const expiresAt = new Date();

    await service.saveInvitation({
      code: "ABCDEF",
      arenaId: "A",
      createdBy: "GCREATOR",
      createdAt: new Date(),
      expiresAt,
      maxUses: 100,
      usedCount: 0,
      isActive: true,
    });

    expect(create).toHaveBeenCalledWith({
      data: {
        code: "abcdef",
        arenaId: "A",
        createdBy: "GCREATOR",
        expiresAt,
        maxUses: 100,
        usedCount: 0,
        isActive: true,
      },
    });
  });
});

describe("boundServices", () => {
  it("builds a service with the shared client and the remaining arguments", () => {
    class Probe {
      constructor(readonly client: unknown, readonly extra: number) {}
    }
    const probe = withPrisma(Probe as never as new (client: PrismaClient, extra: number) => Probe)(7);
    expect(probe.client).toBe(mockSharedClient);
    expect(probe.extra).toBe(7);
  });

  it("binds the shared client as the first argument of a factory", () => {
    const make = bindPrisma((client: PrismaClient, name: string) => ({ client, name }));
    expect(make("router")).toEqual({ client: mockSharedClient, name: "router" });
  });
});

import type { PrismaClient } from "@prisma/client";
import { CancellationRecoveryService } from "../cancellationRecoveryService";
import { createCancellationRefundClaimSource } from "../claimInboxSources";

describe("Batched claim inbox refund source (#1947)", () => {
  it("fetches 50 cancelled arenas in a single batched DB query + user query", async () => {
    const wallet = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
    const arenaIds = Array.from({ length: 50 }, (_, i) => `arena-${i + 1}`);
    const arenas = arenaIds.map((id) => ({
      id,
      updatedAt: new Date("2026-05-01T00:00:00.000Z"),
      rounds: [
        {
          roundNumber: 1,
          state: "CANCELLED",
          updatedAt: new Date("2026-05-01T00:00:00.000Z"),
          playerChoices: [{ userId: "user-1", stake: 10 }],
        },
      ],
    }));

    const prisma = {
      round: {
        findMany: jest.fn().mockResolvedValue(arenaIds.map((arenaId) => ({ arenaId }))),
      },
      arena: {
        findMany: jest.fn().mockResolvedValue(arenas),
        findFirst: jest.fn(),
      },
      user: {
        findMany: jest.fn().mockResolvedValue([{ id: "user-1", walletAddress: wallet }]),
      },
    } as unknown as PrismaClient;

    const arenaReader = {
      readGameState: jest.fn().mockResolvedValue({
        verified: true,
        value: "Cancelled",
      }),
      readPlayerStatus: jest.fn().mockResolvedValue({
        verified: true,
        value: { joined: true, refundClaimed: false },
      }),
    };

    const cancellation = new CancellationRecoveryService(prisma, arenaReader as never);
    const source = createCancellationRefundClaimSource(prisma, cancellation);
    const results = await source(wallet);

    expect(results).toHaveLength(50);
    expect(prisma.arena.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.user.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.arena.findFirst).not.toHaveBeenCalled();
  });

  it("returns unverified partial results when the verification budget expires", async () => {
    const wallet = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
    const arenas = [
      {
        id: "arena-slow-1",
        updatedAt: new Date("2026-05-01T00:00:00.000Z"),
        rounds: [
          {
            roundNumber: 1,
            state: "CANCELLED",
            updatedAt: new Date("2026-05-01T00:00:00.000Z"),
            playerChoices: [{ userId: "user-1", stake: 25 }],
          },
        ],
      },
    ];

    const prisma = {
      arena: { findMany: jest.fn().mockResolvedValue(arenas) },
      user: { findMany: jest.fn().mockResolvedValue([{ id: "user-1", walletAddress: wallet }]) },
    } as unknown as PrismaClient;

    const arenaReader = {
      readGameState: jest.fn(),
      readPlayerStatus: jest.fn(),
    };

    const cancellation = new CancellationRecoveryService(prisma, arenaReader as never);
    const nowSpy = jest.spyOn(Date, "now");
    nowSpy.mockReturnValueOnce(1_000).mockReturnValueOnce(2_000);

    const recoveries = await cancellation.getArenaRecoveries(["arena-slow-1"], {
      budgetMs: 100,
    });

    expect(recoveries).toHaveLength(1);
    expect(recoveries[0].verified).toBe(false);
    expect(arenaReader.readGameState).not.toHaveBeenCalled();
    nowSpy.mockRestore();
  });
});

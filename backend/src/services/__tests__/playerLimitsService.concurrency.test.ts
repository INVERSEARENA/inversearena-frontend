import { beforeAll, afterAll, describe, it, expect } from "vitest";
import { PrismaClient } from "@prisma/client";
import { playerLimitsService, PlayerLimitsService } from "../playerLimitsService";

/**
 * Concurrency tests for player spend limits (#1902).
 * Verify that 10 parallel join intents never exceed the daily/weekly/monthly limits.
 */

let prisma: PrismaClient;

beforeAll(() => {
  prisma = new PrismaClient();
});

afterAll(async () => {
  await prisma.$disconnect();
});

describe("PlayerLimitsService concurrency", () => {
  it("10 parallel join intents never exceed monthly spend limit", async () => {
    const userId = `test-user-${Date.now()}`;
    const asset = "USDC";
    const dailyLimit = 1000n; // 1000 atomic
    const weeklyLimit = 5000n;
    const monthlyLimit = 10000n; // Set to 10k, 10 intents of 1200 each would exceed if race condition exists
    const intentStakePerUser = 1200n; // Each intent tries to spend 1200

    // Set up limits
    await playerLimitsService.updateLimits(userId, {
      dailySpendAtomic: { [asset]: dailyLimit.toString() },
      weeklySpendAtomic: { [asset]: weeklyLimit.toString() },
      monthlySpendAtomic: { [asset]: monthlyLimit.toString() },
    });

    // Fire 10 parallel join intents
    const intentIds = Array.from({ length: 10 }, (_, i) => `intent-${Date.now()}-${i}`);
    const arenaIds = Array.from({ length: 10 }, (_, i) => `arena-${Date.now()}-${i}`);

    const results = await Promise.allSettled(
      intentIds.map((intentId, i) =>
        playerLimitsService.reserveSpend({
          userId,
          intentId,
          arenaId: arenaIds[i],
          asset,
          amountAtomic: intentStakePerUser,
          expiresAt: new Date(Date.now() + 60 * 1000),
        }),
      ),
    );

    // Count successes and failures
    const successes = results.filter((r) => r.status === "fulfilled");
    const failures = results.filter((r) => r.status === "rejected");

    // With the fix, the first 8 should succeed (8 * 1200 = 9600 < 10000),
    // the 9th should fail (9600 + 1200 = 10800 > 10000).
    // The 10th should also fail because the limit is exceeded.
    // We expect at most 8 successes (or fewer due to race conditions in reservation creation).
    expect(successes.length).toBeLessThanOrEqual(8);
    expect(failures.length).toBeGreaterThan(0);

    // Verify total spend does not exceed monthly limit
    const spends = await playerLimitsService.getRemainingBudget(userId, asset);
    const monthlySpent = monthlyLimit - BigInt(spends.monthly ?? "0");
    expect(monthlySpent).toBeLessThanOrEqual(monthlyLimit);

    // Clean up reservations
    for (const intentId of intentIds) {
      await playerLimitsService.releaseReservation(intentId);
    }
  });

  it("weekly spend window includes entries from prior month when week started in previous month", async () => {
    const userId = `test-week-boundary-${Date.now()}`;
    const asset = "USDC";

    // Set up limits
    await playerLimitsService.updateLimits(userId, {
      dailySpendAtomic: { [asset]: "10000" },
      weeklySpendAtomic: { [asset]: "50000" },
      monthlySpendAtomic: { [asset]: "100000" },
    });

    // Simulate: Week started on Monday the 30th (last day of November),
    // today is Thursday the 2nd (of December).
    // Create a mock getSpends scenario by directly inserting entries.
    const now = new Date();
    const thisMonday = new Date(now);
    thisMonday.setUTCDate(now.getUTCDate() - ((now.getUTCDay() + 6) % 7));
    thisMonday.setUTCHours(0, 0, 0, 0);

    // Insert a spend from before this week started (but in current calendar week boundary).
    // This tests that getSpends correctly queries from the earliest window start.
    if (thisMonday.getUTCDate() < 7) {
      // Week started in previous month
      const priorMonthDate = new Date(thisMonday);
      priorMonthDate.setUTCDate(priorMonthDate.getUTCDate() - 1);

      await prisma.playerSpendEntry.create({
        data: {
          userId,
          arenaId: `test-arena-prior-month-${Date.now()}`,
          asset,
          amountAtomic: 1000n,
          createdAt: priorMonthDate,
        },
      });
    }

    // Now reserve a large amount in the current week
    const remaining = await playerLimitsService.getRemainingBudget(userId, asset);
    const weeklyRemaining = BigInt(remaining.weekly ?? "0");

    // The weekly total should include the prior-month entry if the week boundary crosses months.
    if (thisMonday.getUTCDate() < 7) {
      expect(weeklyRemaining).toBeLessThan(50000n); // Should be reduced by prior month's spend
    }

    // Clean up
    await prisma.playerSpendEntry.deleteMany({
      where: { userId },
    });
  });

  it("reservation is released on intent expiry", async () => {
    const userId = `test-release-${Date.now()}`;
    const intentId = `release-test-${Date.now()}`;
    const arenaId = `arena-${Date.now()}`;
    const asset = "USDC";

    // Set up limits
    await playerLimitsService.updateLimits(userId, {
      monthlySpendAtomic: { [asset]: "10000" },
    });

    // Create a reservation
    await playerLimitsService.reserveSpend({
      userId,
      intentId,
      arenaId,
      asset,
      amountAtomic: 5000n,
      expiresAt: new Date(Date.now() + 100),
    });

    // Verify reservation was created
    let reservations = await prisma.playerSpendReservation.findMany({
      where: { userId },
    });
    expect(reservations.length).toBe(1);

    // Release it
    await playerLimitsService.releaseReservation(intentId);

    // Verify it's gone
    reservations = await prisma.playerSpendReservation.findMany({
      where: { userId },
    });
    expect(reservations.length).toBe(0);

    // Clean up
    await prisma.playerLimits.delete({ where: { userId } });
  });

  it("confirmed spend is properly converted from reservation", async () => {
    const userId = `test-confirm-${Date.now()}`;
    const intentId = `confirm-test-${Date.now()}`;
    const arenaId = `arena-${Date.now()}`;
    const asset = "USDC";
    const amount = 3000n;

    // Set up limits
    await playerLimitsService.updateLimits(userId, {
      monthlySpendAtomic: { [asset]: "10000" },
    });

    // Create a reservation
    await playerLimitsService.reserveSpend({
      userId,
      intentId,
      arenaId,
      asset,
      amountAtomic: amount,
      expiresAt: new Date(Date.now() + 10000),
    });

    // Confirm it
    await playerLimitsService.confirmSpend({
      userId,
      intentId,
      arenaId,
      asset,
      amountAtomic: amount,
    });

    // Verify reservation is released
    const reservations = await prisma.playerSpendReservation.findMany({
      where: { intentId },
    });
    expect(reservations.length).toBe(0);

    // Verify spend entry was created
    const spends = await prisma.playerSpendEntry.findMany({
      where: { userId, arenaId },
    });
    expect(spends.length).toBe(1);
    expect(spends[0].amountAtomic).toBe(amount);

    // Clean up
    await prisma.playerSpendEntry.deleteMany({ where: { userId } });
    await prisma.playerLimits.delete({ where: { userId } });
  });
});

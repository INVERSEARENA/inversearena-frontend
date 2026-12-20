/**
 * #1957: p50/p95 of dashboard bootstrap composition for a fixture user with many
 * arenas. Seeds the database in DATABASE_URL (use a scratch one) and Mongo at
 * MONGODB_URI, with the ledger RPC stubbed.
 *
 * Usage: ARENAS=2000 pnpm run bench:dashboard-bootstrap
 */
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import mongoose from "mongoose";
import { prisma } from "../src/db/prisma";
import { redis } from "../src/cache/redisClient";
import { resetLedgerClockCacheForTest, setRpcServerForTest } from "../src/services/ledgerClock";
import { DashboardBootstrapService } from "../src/services/dashboardBootstrapService";

const ARENAS = Number(process.env.ARENAS ?? 2000);
const ROUNDS_PER_ARENA = 5;
const REQUESTS = 40;

async function seed(userId: string): Promise<void> {
  await prisma.user.create({ data: { id: userId, walletAddress: `GBENCH${userId}` } });
  const arenaIds = Array.from({ length: ARENAS }, () => randomUUID());
  await prisma.arena.createMany({ data: arenaIds.map((id) => ({ id, metadata: {} })) });
  const metadata = { playerChoices: [{ userId, choice: "heads", stake: 10 }], resolution: { payouts: [] } };
  await prisma.round.createMany({
    data: arenaIds.flatMap((arenaId) =>
      Array.from({ length: ROUNDS_PER_ARENA }, (_, i) => ({
        arenaId,
        roundNumber: i + 1,
        state: "RESOLVED",
        metadata,
      })),
    ),
  });
}

async function main(): Promise<void> {
  await mongoose.connect(process.env.MONGODB_URI!);
  let sequence = 1;
  setRpcServerForTest({
    getLatestLedger: async () => ({ sequence, id: `ledger-${sequence}`, protocolVersion: "22" }),
  } as never);

  const userId = randomUUID();
  await seed(userId);
  const service = new DashboardBootstrapService(prisma);

  const measure = async (label: string, newLedgerEachRequest: boolean) => {
    const timings: number[] = [];
    let pending = 0;
    for (let i = 0; i < REQUESTS; i += 1) {
      if (newLedgerEachRequest) {
        sequence += 1;
        resetLedgerClockCacheForTest();
      }
      const start = performance.now();
      const { sections } = await service.compose(userId);
      timings.push(performance.now() - start);
      // Drain late loads (outside the timing) so requests do not pile up.
      for (const [name, section] of Object.entries(sections)) {
        if ((section as { pending?: boolean }).pending) {
          pending += 1;
          await service.getSection(userId, name as never);
        }
      }
    }
    timings.sort((a, b) => a - b);
    const at = (q: number) => timings[Math.ceil(q * REQUESTS) - 1]!.toFixed(1);
    console.log(`RESULT ${label}: p50 ${at(0.5)}ms, p95 ${at(0.95)}ms, pending sections ${pending}`);
  };

  await measure("new ledger per request", true);
  await measure("same ledger", false);

  await mongoose.disconnect();
  redis.disconnect();
  await prisma.$disconnect();
}

void main();

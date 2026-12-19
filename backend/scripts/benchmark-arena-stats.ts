/**
 * Benchmark for #1979: SQL aggregate stats path vs the old row-loading path.
 * Run with a small mock Prisma client (no database needed):
 *
 *   pnpm --filter inversearena-backend exec tsx scripts/benchmark-arena-stats.ts
 */
import { performance } from "node:perf_hooks";
import { ArenaStatsService } from "../src/services/arenaStatsService";

const ITERATIONS = Number(process.env.ITERATIONS ?? 500);
const ELIMINATED_ROWS = 50_000;

function makePrisma(useLegacyRows: boolean) {
  const roundId = "round-1";
  return {
    arena: {
      findFirst: async () => ({
        id: "arena-1",
        metadata: { minStake: 50, stakeToken: "XLM" },
        rounds: [{ id: roundId, roundNumber: 1, state: "OPEN", metadata: { playerChoices: [{ stake: 60 }] } }],
      }),
    },
    arenaStats: { findUnique: async () => null, upsert: async () => ({}) },
    pool: { count: async () => 10_000 },
    eliminationLog: {
      findMany: async () =>
        Array.from({ length: ELIMINATED_ROWS }, (_, i) => ({ userId: `user-${i}` })),
    },
    roundChoice: {
      aggregate: async () => ({ _sum: { stakeAtomic: 600_000_000n } }),
    },
    $queryRaw: async () => [{ count: BigInt(useLegacyRows ? 1 : 1) }],
  };
}

async function time(label: string, run: () => Promise<unknown>) {
  const start = performance.now();
  for (let i = 0; i < ITERATIONS; i += 1) await run();
  const elapsed = performance.now() - start;
  console.log(`${label}: ${elapsed.toFixed(1)}ms for ${ITERATIONS} iterations (${(elapsed / ITERATIONS).toFixed(3)}ms/op)`);
  return elapsed;
}

async function main() {
  const reader = { getSnapshotOrThrow: async () => { throw new Error("offline"); } };
  const service = new ArenaStatsService(makePrisma(false) as never, reader as never);
  await time("aggregate path", () => service.getArenaStats("arena-1"));
  const legacy = makePrisma(true);
  (legacy as unknown as { $queryRaw?: unknown }).$queryRaw = undefined;
  const legacyService = new ArenaStatsService(legacy as never, reader as never);
  await time("legacy row-load path", () => legacyService.getArenaStats("arena-1"));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

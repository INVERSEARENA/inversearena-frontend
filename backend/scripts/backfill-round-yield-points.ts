#!/usr/bin/env tsx
/**
 * Backfill materialized round yield points (#1978).
 *
 * Rebuilds `round_yield_points` for every arena that has a resolved or
 * settled round. Safe to re-run: each arena is recomputed from round 1.
 *
 * Usage:
 *   pnpm exec tsx scripts/backfill-round-yield-points.ts
 *   pnpm exec tsx scripts/backfill-round-yield-points.ts --arena <arenaId>
 */

import { PrismaClient } from "@prisma/client";
import { RoundYieldMaterializer } from "../src/services/arenaYieldService";

async function main(): Promise<void> {
  const prisma = new PrismaClient();
  const materializer = new RoundYieldMaterializer(prisma);
  const arenaFlag = process.argv.indexOf("--arena");
  const onlyArena = arenaFlag >= 0 ? process.argv[arenaFlag + 1] : undefined;

  try {
    const arenaIds = onlyArena
      ? [onlyArena]
      : (
          await prisma.round.findMany({
            where: { state: { in: ["RESOLVED", "SETTLED"] } },
            distinct: ["arenaId"],
            select: { arenaId: true },
          })
        ).map((row) => row.arenaId);

    let points = 0;
    for (const arenaId of arenaIds) {
      const written = await materializer.materializeFrom(arenaId, 1);
      points += written;
      console.log(`arena ${arenaId}: ${written} point(s)`);
    }
    console.log(`Backfilled ${points} point(s) across ${arenaIds.length} arena(s).`);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

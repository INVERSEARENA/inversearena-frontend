#!/usr/bin/env tsx
/**
 * Arena yield page benchmark (#1978).
 *
 * Seeds a throwaway arena with N resolved rounds in the database pointed to
 * by DATABASE_URL, then times one page of the yield series two ways:
 *   - legacy: load every resolved round, parse its metadata, slice in memory
 *   - materialized: keyset read of the page from round_yield_points
 * It also checks that both return the same points, then deletes the arena.
 *
 * Usage:
 *   pnpm exec tsx scripts/benchmark-arena-yield.ts --rounds 1000 --limit 100 --runs 50
 */

import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { getConfiguredNetwork } from "../src/config/network";
import { getAssetMetadata } from "../src/types/asset";
import {
  ArenaYieldService,
  RoundYieldMaterializer,
  computeYieldPoints,
} from "../src/services/arenaYieldService";

function arg(name: string, fallback: number): number {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? Number(process.argv[index + 1]) : fallback;
}

async function time(runs: number, fn: () => Promise<unknown>): Promise<number> {
  await fn();
  const start = process.hrtime.bigint();
  for (let i = 0; i < runs; i += 1) await fn();
  return Number(process.hrtime.bigint() - start) / 1e6 / runs;
}

async function main(): Promise<void> {
  const rounds = arg("rounds", 1000);
  const limit = arg("limit", 100);
  const runs = arg("runs", 50);
  const prisma = new PrismaClient();
  const network = getConfiguredNetwork();
  const arenaId = randomUUID();
  const decimals = getAssetMetadata("USDC").decimals;

  try {
    await prisma.arena.create({
      data: { id: arenaId, network, metadata: { stakeToken: "USDC" } } as never,
    });
    await prisma.round.createMany({
      data: Array.from({ length: rounds }, (_, i) => ({
        network,
        arenaId,
        roundNumber: i + 1,
        state: "RESOLVED",
        metadata: {
          oracleYield: 1.25,
          resolution: {
            payouts: [{ yieldAmount: { atomicAmount: String(1000 + i), asset: { code: "USDC" } } }],
          },
        },
      })),
    });
    await new RoundYieldMaterializer(prisma).materializeFrom(arenaId, 1);

    const legacyPage = async () => {
      const all = await prisma.round.findMany({
        where: { arenaId, state: { in: ["RESOLVED", "SETTLED"] } },
        orderBy: [{ roundNumber: "asc" }, { id: "asc" }],
        select: { roundNumber: true, metadata: true, updatedAt: true, state: true },
      });
      return computeYieldPoints(all, decimals).slice(rounds - limit, rounds);
    };
    const service = new ArenaYieldService(prisma);
    const lastCursor = Buffer.from(JSON.stringify({ afterRound: rounds - limit })).toString("base64url");
    const materializedPage = () => service.getYieldSeries(arenaId, { limit, cursor: lastCursor });

    const legacy = (await legacyPage()).map((p) => p.cumulativeAtomic.toString());
    const materialized = (await materializedPage()).points.map((p) =>
      p.cumulative.replace(".", "").replace(/^0+(?=\d)/, ""),
    );
    if (JSON.stringify(legacy) !== JSON.stringify(materialized)) {
      throw new Error("Legacy and materialized pages differ");
    }

    const legacyMs = await time(runs, legacyPage);
    const materializedMs = await time(runs, materializedPage);
    console.log(`rounds=${rounds} limit=${limit} runs=${runs}`);
    console.log(`legacy       ${legacyMs.toFixed(2)} ms/page`);
    console.log(`materialized ${materializedMs.toFixed(2)} ms/page`);
    console.log(`speedup      ${(legacyMs / materializedMs).toFixed(1)}x`);
  } finally {
    await prisma.roundYieldPoint.deleteMany({ where: { arenaId } });
    await prisma.round.deleteMany({ where: { arenaId } });
    await prisma.arena.deleteMany({ where: { id: arenaId } });
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

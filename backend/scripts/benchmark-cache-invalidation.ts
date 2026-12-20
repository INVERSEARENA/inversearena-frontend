/**
 * #1956: times one invalidateTags call over 10 tags x 1,000 keys.
 * Usage: REDIS_URL=redis://localhost:6379 pnpm run bench:cache-invalidation
 */
import { performance } from "node:perf_hooks";
import { cache } from "../src/cache/cacheService";
import { redis } from "../src/cache/redisClient";

const TAGS = 10;
const KEYS_PER_TAG = 1_000;
const RUNS = 10;
const BUDGET_MS = 20;

async function main(): Promise<void> {
  const tags = Array.from({ length: TAGS }, (_, i) => `bench:${process.pid}:${i}`);
  const timings: number[] = [];

  for (let run = 0; run < RUNS; run += 1) {
    await Promise.all(
      tags.flatMap((tag) =>
        Array.from({ length: KEYS_PER_TAG }, (_, i) => cache.set(`${tag}:key:${i}`, i, 60, { tags: [tag] })),
      ),
    );
    const start = performance.now();
    await cache.invalidateTags(tags);
    timings.push(performance.now() - start);
  }

  await redis.del(...tags.map((tag) => `tag:ver:${tag}`));
  redis.disconnect();

  timings.sort((a, b) => a - b);
  const median = timings[Math.floor(RUNS / 2)]!;
  const max = timings[RUNS - 1]!;
  console.log(`${TAGS} tags x ${KEYS_PER_TAG} keys: median ${median.toFixed(1)}ms, max ${max.toFixed(1)}ms`);
  if (median >= BUDGET_MS) process.exitCode = 1;
}

void main();

import { cache } from "../../src/cache/cacheService";
import { redis } from "../../src/cache/redisClient";

const run = `it-${process.pid}-${Date.now()}`;
const tag = (name: string) => `${run}:${name}`;
const write = (key: string, tags: string[], ttl = 60) => cache.set(`${run}:${key}`, { key }, ttl, { tags });

describe("tagged cache invalidation against Redis (#1956)", () => {
  it("purges every member of several tags and returns deleted counts", async () => {
    await write("a", [tag("one")]);
    await write("b", [tag("one"), tag("two")]);
    await write("c", [tag("two")]);

    await expect(cache.invalidateTags([tag("one"), tag("two"), tag("one")])).resolves.toEqual({
      [tag("one")]: 2,
      [tag("two")]: 1,
    });
    await expect(redis.exists(`${run}:a`, `${run}:b`, `${run}:c`, `${run}:b:tag_versions`)).resolves.toBe(0);
    await expect(redis.exists(`tag:${tag("one")}`, `tag:${tag("two")}`)).resolves.toBe(0);
  });

  it("reports zero for missing tags and does nothing for none", async () => {
    await expect(cache.invalidateTags([tag("absent")])).resolves.toEqual({ [tag("absent")]: 0 });
    await expect(cache.invalidateTags([])).resolves.toEqual({});
  });

  it("only ever extends a tag set's TTL", async () => {
    await write("long", [tag("ttl")], 600);
    await write("short", [tag("ttl")], 5);

    expect(await redis.ttl(`tag:${tag("ttl")}`)).toBeGreaterThan(590);
  });

  it("handles more members than one unpack chunk", async () => {
    await Promise.all(Array.from({ length: 2_500 }, (_, i) => write(`bulk:${i}`, [tag("bulk")])));

    await expect(cache.invalidateTags([tag("bulk")])).resolves.toEqual({ [tag("bulk")]: 2_500 });
  });

  it("never orphans a key written concurrently with invalidation", async () => {
    const keys = Array.from({ length: 200 }, (_, i) => `race:${i}`);
    await Promise.all(
      keys.flatMap((key, i) => [write(key, [tag("race")]), ...(i % 20 === 0 ? [cache.invalidateTags([tag("race")])] : [])]),
    );

    // Whatever survived is still tracked, so one more invalidation removes it all.
    await cache.invalidateTags([tag("race")]);
    await expect(redis.exists(...keys.map((key) => `${run}:${key}`))).resolves.toBe(0);
  });
});

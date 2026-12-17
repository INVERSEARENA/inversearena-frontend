import http from "node:http";
import type { AddressInfo } from "node:net";
import express, { type Response } from "express";
import type Redis from "ioredis";
import { RedisLeaseLimiter } from "@inversearena/rate-limit";
import { redis } from "../../src/cache/redisClient";
import { errorHandler } from "../../src/middleware/errorHandler";
import {
  createSseConnectionLimitMiddleware,
  renewSseLease,
} from "../../src/middleware/sseConnectionLimit";

const ARENA = `arena-sse-${process.pid}`;
const ARENA_KEY = `sse:arena:${ARENA}`;
const ipKey = (ip: string) => `sse:ip:${ip}`;

/** One backend replica: its own app, Redis connection and limiter. */
async function startReplica(ttlMs = 45_000) {
  const connection: Redis = redis.duplicate();
  const open: Response[] = [];
  const app = express();
  app.get(
    "/arenas/:id/stream",
    createSseConnectionLimitMiddleware(new RedisLeaseLimiter(connection, ttlMs)),
    (_req, res) => {
      open.push(res);
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write("event: snapshot\n\n");
    },
  );
  app.use(errorHandler);
  const server = await new Promise<http.Server>((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  return {
    port: (server.address() as AddressInfo).port,
    connection,
    heartbeat: () => open.forEach(renewSseLease),
    stop: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await connection.quit().catch(() => undefined);
    },
  };
}
type Replica = Awaited<ReturnType<typeof startReplica>>;

function stream(replica: Replica, ip: string) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; close: () => void }>(
    (resolve, reject) => {
      const req = http.get(
        {
          port: replica.port,
          host: "127.0.0.1",
          path: `/arenas/${ARENA}/stream`,
          headers: { "X-Forwarded-For": ip },
          agent: false,
        },
        (res) => {
          res.on("error", () => undefined);
          res.resume();
          resolve({ status: res.statusCode!, headers: res.headers, close: () => req.destroy() });
        },
      );
      req.on("error", reject);
    },
  );
}

async function waitFor(condition: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("cluster-wide SSE connection caps (#1885)", () => {
  const replicas: Replica[] = [];
  const start = async (ttlMs?: number) => {
    const replica = await startReplica(ttlMs);
    replicas.push(replica);
    return replica;
  };

  beforeEach(async () => {
    process.env.SSE_MAX_CONNECTIONS_PER_IP = "2";
    process.env.SSE_MAX_CONNECTIONS_PER_ARENA = "3";
    await redis.del(ARENA_KEY, ipKey("198.51.100.1"), ipKey("198.51.100.2"), ipKey("198.51.100.3"));
  });

  afterEach(async () => {
    await Promise.all(replicas.splice(0).map((replica) => replica.stop()));
    delete process.env.SSE_MAX_CONNECTIONS_PER_IP;
    delete process.env.SSE_MAX_CONNECTIONS_PER_ARENA;
  });

  it("enforces one per-IP cap across two replicas and frees slots on close", async () => {
    const [a, b] = [await start(), await start()];
    const first = await stream(a, "198.51.100.1");
    expect(first.status).toBe(200);
    expect((await stream(b, "198.51.100.1")).status).toBe(200);

    for (const replica of [a, b]) {
      const rejected = await stream(replica, "198.51.100.1");
      expect(rejected.status).toBe(429);
      expect(Number(rejected.headers["retry-after"])).toBeGreaterThanOrEqual(1);
    }

    first.close();
    await waitFor(async () => (await redis.zcard(ipKey("198.51.100.1"))) === 1);
    expect((await stream(b, "198.51.100.1")).status).toBe(200);
  });

  it("enforces one per-arena cap across two replicas under concurrent connects", async () => {
    const [a, b] = [await start(), await start()];
    const results = await Promise.all(
      [a, b, a, b, a, b].map((replica, i) => stream(replica, `198.51.100.${(i % 3) + 1}`)),
    );
    expect(results.filter((result) => result.status === 200)).toHaveLength(3);
    expect(await redis.zcard(ARENA_KEY)).toBe(3);
  });

  it("reclaims the slots of a crashed replica but keeps renewed ones", async () => {
    const [crashed, healthy] = [await start(600), await start(600)];
    await stream(crashed, "198.51.100.1");
    await stream(healthy, "198.51.100.1");
    expect((await stream(healthy, "198.51.100.1")).status).toBe(429);

    // A crash: the lease is never released or renewed again.
    crashed.connection.disconnect();
    const heartbeat = setInterval(healthy.heartbeat, 100);
    try {
      await new Promise((resolve) => setTimeout(resolve, 900));
      expect((await stream(healthy, "198.51.100.1")).status).toBe(200);
      expect((await stream(healthy, "198.51.100.1")).status).toBe(429);
    } finally {
      clearInterval(heartbeat);
    }
  });
});

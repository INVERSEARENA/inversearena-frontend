import { EventEmitter } from "node:events";
import type { Request, Response } from "express";
import {
  createSseConnectionLimitMiddleware,
  renewSseLease,
  type SseLeases,
} from "../../src/middleware/sseConnectionLimit";
import {
  sseActiveStreams,
  sseLimiterRedisFailuresTotal,
  sseStreamsRejectedTotal,
} from "../../src/utils/metrics";

type TestResponse = Response & EventEmitter;

function request(ip: string, arenaId: string, headers: Record<string, string> = {}): Request {
  return { headers, params: { id: arenaId }, socket: { remoteAddress: ip } } as unknown as Request;
}

function response(): TestResponse {
  return Object.assign(new EventEmitter(), { locals: {}, set: jest.fn() }) as unknown as TestResponse;
}

/** Leases that always fail, as when Redis is down. */
function downLeases() {
  const down = () => Promise.reject(new Error("redis down"));
  return { acquire: jest.fn(down), renew: jest.fn(down), release: jest.fn(down) } as jest.Mocked<SseLeases>;
}

function grantingLeases() {
  return {
    acquire: jest.fn().mockResolvedValue({ acquired: true }),
    renew: jest.fn().mockResolvedValue(undefined),
    release: jest.fn().mockResolvedValue(undefined),
  } as jest.Mocked<SseLeases>;
}

type Middleware = ReturnType<typeof createSseConnectionLimitMiddleware>;

/** Run the middleware; returns the response and what `next` received. */
async function connect(middleware: Middleware, req: Request, res = response()) {
  const next = jest.fn();
  await middleware(req, res, next);
  return { res, next };
}

describe("SSE connection limiting (#1225, #1885)", () => {
  beforeEach(() => {
    sseActiveStreams.reset();
    sseStreamsRejectedTotal.reset();
    sseLimiterRedisFailuresTotal.reset();
    process.env.SSE_MAX_CONNECTIONS_PER_IP = "1";
    process.env.SSE_MAX_CONNECTIONS_PER_ARENA = "1";
  });

  afterEach(() => {
    delete process.env.SSE_MAX_CONNECTIONS_PER_IP;
    delete process.env.SSE_MAX_CONNECTIONS_PER_ARENA;
    delete process.env.SSE_LIMIT_FAIL_CLOSED;
  });

  describe("with shared leases", () => {
    it("leases by client address block and arena", async () => {
      const leases = grantingLeases();
      const middleware = createSseConnectionLimitMiddleware(leases);
      await connect(
        middleware,
        request("10.0.0.1", "arena-1", { "x-forwarded-for": "198.51.100.9, 2001:db8:1:2:3:4:5:6" }),
      );

      expect(leases.acquire).toHaveBeenCalledWith(expect.any(String), [
        { key: "sse:ip:2001:db8:1:2::/64", limit: 1 },
        { key: "sse:arena:arena-1", limit: 1 },
      ]);
    });

    it.each([
      [0, "SSE_IP_CONNECTION_LIMIT", "ip"],
      [1, "SSE_ARENA_CONNECTION_LIMIT", "arena"],
    ])("rejects with 429 and Retry-After when scope %i is full", async (fullScope, code, scope) => {
      const leases = grantingLeases();
      leases.acquire.mockResolvedValue({ acquired: false, fullScope });
      const { res, next } = await connect(
        createSseConnectionLimitMiddleware(leases),
        request("192.0.2.1", "arena-1"),
      );

      expect(next).toHaveBeenCalledWith(expect.objectContaining({ status: 429, code }));
      expect(res.set).toHaveBeenCalledWith("Retry-After", expect.stringMatching(/^\d+$/));
      const { values } = await sseStreamsRejectedTotal.get();
      expect(values).toEqual([expect.objectContaining({ labels: { limit: scope, mode: "global" }, value: 1 })]);

      res.emit("finish");
      expect(leases.release).not.toHaveBeenCalled();
    });

    it("renews on heartbeat until the stream closes, then releases once", async () => {
      const leases = grantingLeases();
      const { res, next } = await connect(
        createSseConnectionLimitMiddleware(leases),
        request("192.0.2.1", "arena-1"),
      );
      expect(next).toHaveBeenCalledWith();
      expect((await sseActiveStreams.get()).values[0]?.value).toBe(1);

      renewSseLease(res);
      res.emit("close");
      res.emit("finish");
      renewSseLease(res);

      const leaseId = leases.acquire.mock.calls[0]![0];
      const keys = ["sse:ip:192.0.2.1", "sse:arena:arena-1"];
      expect(leases.renew.mock.calls).toEqual([[leaseId, keys]]);
      expect(leases.release.mock.calls).toEqual([[leaseId, keys]]);
      expect((await sseActiveStreams.get()).values[0]?.value).toBe(0);
    });

    it("releases the lease of a client that disconnects while it is acquired", async () => {
      const leases = grantingLeases();
      const res = response();
      const pending = connect(
        createSseConnectionLimitMiddleware(leases),
        request("192.0.2.1", "arena-1"),
        res,
      );
      res.emit("close");
      const { next } = await pending;

      expect(next).not.toHaveBeenCalled();
      expect(leases.release).toHaveBeenCalledTimes(1);
      expect((await sseActiveStreams.get()).values[0]?.value ?? 0).toBe(0);
    });
  });

  describe("while Redis is unavailable", () => {
    it("applies the per-IP cap to this process's streams", async () => {
      const middleware = createSseConnectionLimitMiddleware(downLeases());
      const first = await connect(middleware, request("192.0.2.10", "arena-1"));
      const second = await connect(middleware, request("192.0.2.10", "arena-2"));

      expect(first.next).toHaveBeenCalledWith();
      expect(second.next).toHaveBeenCalledWith(
        expect.objectContaining({ status: 429, code: "SSE_IP_CONNECTION_LIMIT" }),
      );
      const { values } = await sseLimiterRedisFailuresTotal.get();
      expect(values).toEqual([expect.objectContaining({ labels: { operation: "acquire" }, value: 2 })]);
    });

    it("applies the per-arena cap to this process's streams", async () => {
      const middleware = createSseConnectionLimitMiddleware(downLeases());
      await connect(middleware, request("192.0.2.11", "arena-1"));
      const second = await connect(middleware, request("192.0.2.12", "arena-1"));

      expect(second.next).toHaveBeenCalledWith(
        expect.objectContaining({ status: 429, code: "SSE_ARENA_CONNECTION_LIMIT" }),
      );
    });

    it("counts streams that were admitted while Redis was up", async () => {
      const leases = grantingLeases();
      const middleware = createSseConnectionLimitMiddleware(leases);
      await connect(middleware, request("192.0.2.13", "arena-1"));
      leases.acquire.mockRejectedValue(new Error("redis down"));

      const { next } = await connect(middleware, request("192.0.2.13", "arena-1"));
      expect(next).toHaveBeenCalledWith(expect.objectContaining({ status: 429 }));
    });

    it("frees the local slots exactly once when a stream closes", async () => {
      const middleware = createSseConnectionLimitMiddleware(downLeases());
      const { res } = await connect(middleware, request("192.0.2.14", "arena-1"));
      res.emit("close");
      res.emit("finish");

      const { next } = await connect(middleware, request("192.0.2.14", "arena-1"));
      expect(next).toHaveBeenCalledWith();
    });

    it("refuses new streams with 503 when configured to fail closed", async () => {
      process.env.SSE_LIMIT_FAIL_CLOSED = "true";
      const { res, next } = await connect(
        createSseConnectionLimitMiddleware(downLeases()),
        request("192.0.2.15", "arena-1"),
      );
      expect(next).toHaveBeenCalledWith(
        expect.objectContaining({ status: 503, code: "SSE_LIMITER_UNAVAILABLE" }),
      );
      expect(res.set).toHaveBeenCalledWith("Retry-After", expect.any(String));
    });
  });
});

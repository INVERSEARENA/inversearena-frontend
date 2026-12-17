import { randomUUID } from "node:crypto";
import type { NextFunction, Request, RequestHandler, Response } from "express";
import {
  RedisLeaseLimiter,
  clientAddressBlock,
  resolveClientIp,
  type LeaseAcquireResult,
} from "@inversearena/rate-limit";
import { redis } from "../cache/redisClient";
import { apiError } from "../utils/apiError";
import { logger } from "../utils/logger";
import {
  sseActiveStreams,
  sseLimiterRedisFailuresTotal,
  sseStreamsRejectedTotal,
} from "../utils/metrics";
import { env, type EnvKey } from "../config/env";

const DEFAULT_MAX_CONNECTIONS_PER_IP = 5;
const DEFAULT_MAX_CONNECTIONS_PER_ARENA = 100;
/** Three arena-stream heartbeats, so one missed renewal does not drop a lease. */
const DEFAULT_LEASE_TTL_SECONDS = 45;
/** A stream must not wait on an unreachable Redis before falling back. */
const REDIS_TIMEOUT_MS = 1_000;
const RETRY_AFTER_SECONDS = 15;

type Scope = "ip" | "arena";
const SCOPES: readonly Scope[] = ["ip", "arena"];

const REJECTIONS: Record<Scope, { code: string; message: string }> = {
  ip: {
    code: "SSE_IP_CONNECTION_LIMIT",
    message: "Too many active event streams for this client",
  },
  arena: {
    code: "SSE_ARENA_CONNECTION_LIMIT",
    message: "Too many active event streams for this arena",
  },
};

function readPositiveInt(name: EnvKey, fallback: number): number {
  const raw = env[name];
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 1 ? parsed : fallback;
}

function withTimeout<T>(work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("Redis did not answer in time")), REDIS_TIMEOUT_MS);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Extend this stream's lease. The stream controller calls it on every
 * heartbeat; it does nothing on a response that holds no lease.
 */
export function renewSseLease(res: Response): void {
  (res.locals?.renewSseLease as (() => void) | undefined)?.();
}

export type SseLeases = Pick<RedisLeaseLimiter, "acquire" | "renew" | "release">;

/**
 * Caps long-lived SSE subscriptions independently by client IP and arena,
 * across every replica (#1885).
 *
 * Each stream holds a lease in Redis (`sse:ip:<ip>` and `sse:arena:<id>`)
 * that is renewed by the stream's heartbeat and released when it closes. The
 * leases of a crashed process expire by themselves.
 *
 * If Redis is unavailable, the caps are applied to this process's own streams
 * instead, or new streams are refused when `SSE_LIMIT_FAIL_CLOSED` is set.
 * Streams admitted that way are added to the shared count by their next
 * heartbeat once Redis is back.
 */
export function createSseConnectionLimitMiddleware(
  leases: SseLeases = new RedisLeaseLimiter(
    redis,
    readPositiveInt("SSE_LEASE_TTL_SECONDS", DEFAULT_LEASE_TTL_SECONDS) * 1_000,
  ),
): RequestHandler {
  /** Streams open on this process, per lease key: the fallback's counts. */
  const local = new Map<string, number>();

  return async (req: Request, res: Response, next: NextFunction) => {
    // Without a trusted proxy header, the socket's peer is the client.
    const ip = resolveClientIp(
      req.headers,
      undefined,
      req.socket.remoteAddress || "unknown",
    );
    const keys = [
      `sse:ip:${clientAddressBlock(ip)}`,
      `sse:arena:${req.params.id ?? "unknown"}`,
    ];
    const limits = [
      readPositiveInt("SSE_MAX_CONNECTIONS_PER_IP", DEFAULT_MAX_CONNECTIONS_PER_IP),
      readPositiveInt("SSE_MAX_CONNECTIONS_PER_ARENA", DEFAULT_MAX_CONNECTIONS_PER_ARENA),
    ];
    const leaseId = randomUUID();

    const reject = (scope: Scope, mode: "global" | "local"): void => {
      sseStreamsRejectedTotal.inc({ limit: scope, mode });
      res.set("Retry-After", String(RETRY_AFTER_SECONDS));
      next(apiError(429, REJECTIONS[scope].code, REJECTIONS[scope].message));
    };
    const onRedisFailure = (operation: "acquire" | "renew" | "release") => (err: unknown) => {
      sseLimiterRedisFailuresTotal.inc({ operation });
      logger.warn({ err, operation }, "SSE connection lease call to Redis failed");
    };

    // The client can disconnect while the lease is being acquired, so this has
    // to be listening before the first await. Redis runs the release after the
    // acquire because both go through the same connection, in order.
    let closed = false;
    let counted = false;
    const release = (): void => {
      if (closed) return;
      closed = true;
      if (counted) {
        sseActiveStreams.dec();
        for (const key of keys) {
          const remaining = (local.get(key) ?? 1) - 1;
          if (remaining > 0) local.set(key, remaining);
          else local.delete(key);
        }
      }
      leases.release(leaseId, keys).catch(onRedisFailure("release"));
    };
    res.once("close", release);
    res.once("finish", release);

    let shared: LeaseAcquireResult | null = null;
    try {
      shared = await withTimeout(
        leases.acquire(leaseId, keys.map((key, i) => ({ key, limit: limits[i]! }))),
      );
    } catch (err) {
      onRedisFailure("acquire")(err);
    }
    if (closed) return;

    if (shared && !shared.acquired) {
      closed = true; // Nothing to release.
      reject(SCOPES[shared.fullScope]!, "global");
      return;
    }
    if (!shared) {
      if (env.SSE_LIMIT_FAIL_CLOSED === "true" || env.SSE_LIMIT_FAIL_CLOSED === "1") {
        res.set("Retry-After", String(RETRY_AFTER_SECONDS));
        next(apiError(503, "SSE_LIMITER_UNAVAILABLE", "Event streams are temporarily unavailable"));
        return;
      }
      const full = keys.findIndex((key, i) => (local.get(key) ?? 0) >= limits[i]!);
      if (full !== -1) {
        reject(SCOPES[full]!, "local");
        return;
      }
    }

    counted = true;
    sseActiveStreams.inc();
    for (const key of keys) local.set(key, (local.get(key) ?? 0) + 1);
    res.locals.renewSseLease = () => {
      if (!closed) leases.renew(leaseId, keys).catch(onRedisFailure("renew"));
    };
    next();
  };
}

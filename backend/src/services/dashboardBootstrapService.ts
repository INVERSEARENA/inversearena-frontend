/**
 * Dashboard bootstrap composer (#1501).
 *
 * GET /api/dashboard/bootstrap returns the wallet-scoped dashboard payload in
 * one round trip. Every section is read from the existing authorized service
 * that already backs its source endpoint — no section re-implements a domain
 * query:
 *
 *   profile        → userProfileService.getUserProfileSummary  (GET /api/users/me)
 *   watchlist      → WatchlistService.list                     (GET /api/users/me/watchlist)
 *   portfolio      → PortfolioExposureService.getPortfolioExposure (GET /api/users/me/portfolio)
 *   notifications  → NotificationPreferencesService.getPreferences  (GET /api/users/me/notifications)
 *   platform       → MaintenanceService.getStatus              (GET /api/maintenance/status)
 *
 * Sections are declared in a registry with their own cache policy, bootstrap
 * budget and hard timeout, and are composed in parallel within TOTAL_BUDGET_MS.
 * Results are cached per (user, ledger) — the platform section is public and
 * keyed globally — and concurrent requests for the same key share one load.
 *
 * A section that misses the budget comes back with `pending: true` while its
 * load carries on; the client fetches it from
 * GET /api/dashboard/bootstrap/sections/:section, which joins that same load.
 * `stale` means no fresh value arrived but a recent one for the *same
 * principal* exists (#1957).
 */

import { createHash, randomUUID } from "crypto";
import type { PrismaClient } from "@prisma/client";
import { WatchlistService } from "./watchlistService";
import { PortfolioExposureService, type PortfolioExposure } from "./portfolioExposureService";
import { NotificationPreferencesService, type NotificationPreferences } from "./notificationPreferencesService";
import { MaintenanceService, type MaintenanceStatusView } from "./maintenanceService";
import { getUserProfileSummary, type ProfileSummary } from "./userProfileService";
import { getCurrentLedgerSequence } from "./ledgerClock";
import { issueSignedServerTime } from "./serverTimeService";
import { getStellarConfig } from "../config/stellarConfig";
import {
  dashboardBootstrapTotal,
  dashboardBootstrapSectionDuration,
  dashboardBootstrapSectionFailures,
  dashboardBootstrapSectionCache,
} from "../utils/metrics";
import { BoundedCache } from "../utils/boundedCache";

export type SectionState = "ok" | "unavailable" | "stale";

export interface BootstrapSection<T> {
  state: SectionState;
  data: T | null;
  etag: string;
  latencyMs: number;
  /** True when the load is still running and should be fetched lazily. */
  pending: boolean;
  /** Populated for `stale`/`unavailable` — never contains user input. */
  error?: { reason: "timeout" | "error"; code: string; message: string };
}

export interface DashboardBootstrapResponse {
  version: 1;
  requestId: string;
  /** Signed server-time token; null when the JWT keyring is unavailable. */
  serverTime: { serverTimeMs: number; issuedAt: string; token: string } | null;
  serverTimeError?: string;
  /** Hash of the protocol configuration this payload was built against. */
  configRevision: string;
  /** Current ledger sequence; null when the RPC is unreachable (degraded). */
  ledgerSequence: number | null;
  generatedAtMs: number;
  outcome: "ok" | "partial";
  sections: {
    profile: BootstrapSection<ProfileSummary>;
    watchlist: BootstrapSection<{ watchedArenaIds: string[] }>;
    portfolio: BootstrapSection<PortfolioExposure>;
    notifications: BootstrapSection<NotificationPreferences>;
    platform: BootstrapSection<MaintenanceStatusView>;
  };
}

type Sections = DashboardBootstrapResponse["sections"];
export type SectionName = keyof Sections;

/** Longest the bootstrap response waits for any section. */
export const TOTAL_BUDGET_MS = 400;
/** Share of the budget spent learning the current ledger before loading uncached. */
export const LEDGER_WAIT_MS = 100;
/** How long a successful read may serve `stale` after a failed or late refresh. */
export const SECTION_CACHE_TTL_MS = 30_000;
/** Upper bound on cached sections per process; the oldest entry is evicted. */
export const MAX_CACHED_SECTIONS = 10_000;

export interface SectionPolicy {
  /** `private` entries are keyed by user; `public` ones are shared. */
  scope: "private" | "public";
  /** How long the bootstrap waits before marking the section pending. */
  budgetMs: number;
  /** When the load itself is abandoned. */
  timeoutMs: number;
}

export const SECTION_POLICIES: Readonly<Record<SectionName, SectionPolicy>> = {
  profile: { scope: "private", budgetMs: 350, timeoutMs: 5_000 },
  watchlist: { scope: "private", budgetMs: 250, timeoutMs: 3_000 },
  portfolio: { scope: "private", budgetMs: TOTAL_BUDGET_MS, timeoutMs: 10_000 },
  notifications: { scope: "private", budgetMs: 250, timeoutMs: 3_000 },
  platform: { scope: "public", budgetMs: 300, timeoutMs: 5_000 },
};

export function isSectionName(value: string): value is SectionName {
  return Object.prototype.hasOwnProperty.call(SECTION_POLICIES, value);
}

type SectionLoaders = {
  [Name in SectionName]: (userId: string) => Promise<NonNullable<Sections[Name]["data"]>>;
};

class SectionTimeoutError extends Error {
  constructor(ms: number) {
    super(`section timed out after ${ms}ms`);
    this.name = "SectionTimeoutError";
  }
}

interface CachedSection {
  data: unknown;
  etag: string;
  cachedAt: number;
  /** Ledger the value was read at; null when the RPC was unreachable. */
  ledger: number | null;
}

/**
 * Process-local section cache. Keys are `userId:section` for wallet-private
 * sections and `public:section` for the platform section, so a wallet's data
 * can never be served to another principal.
 */
const sectionCache = new BoundedCache<string, CachedSection>({
  maxEntries: MAX_CACHED_SECTIONS,
  ttlMs: SECTION_CACHE_TTL_MS,
  name: "dashboard-bootstrap",
});
const inFlight = new Map<string, Promise<CachedSection>>();

export function resetSectionCacheForTest(): void {
  sectionCache.clear();
  inFlight.clear();
}

/** O(1) insert; Map order makes the first key the least recently written. */
function remember(key: string, entry: CachedSection): void {
  sectionCache.set(key, entry);
}

/** Resolves to `onTimeout()` if the promise has not settled within `ms`. */
function within<T>(promise: Promise<T>, ms: number, onTimeout: () => T): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      try {
        resolve(onTimeout());
      } catch (error) {
        reject(error);
      }
    }, ms);
    promise.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

function generateETag(serialized: string): string {
  return `"${createHash("sha1").update(serialized).digest("hex").slice(0, 20)}"`;
}

/** A value without a fresh read behind it: recent cache if any, else nothing. */
function fallbackSection<T>(
  key: string,
  latencyMs: number,
  pending: boolean,
  error: NonNullable<BootstrapSection<T>["error"]>,
): BootstrapSection<T> {
  const cached = sectionCache.get(key);
  if (cached && Date.now() - cached.cachedAt <= SECTION_CACHE_TTL_MS) {
    return { state: "stale", data: cached.data as T, etag: cached.etag, latencyMs, pending, error };
  }
  return {
    state: "unavailable",
    data: null,
    etag: generateETag(`unavailable:${key}:${Date.now()}`),
    latencyMs,
    pending,
    error,
  };
}

/** Stable revision of the protocol configuration this payload was built with. */
function computeConfigRevision(): string {
  try {
    const stellar = getStellarConfig();
    return createHash("sha256")
      .update(
        JSON.stringify({
          sorobanRpcUrl: stellar.sorobanRpcUrl,
          networkPassphrase: stellar.networkPassphrase,
          roundConfirmPollMs: stellar.roundConfirmPollMs,
          roundConfirmMaxPolls: stellar.roundConfirmMaxPolls,
        }),
      )
      .digest("hex")
      .slice(0, 16);
  } catch {
    return "unconfigured";
  }
}

export class DashboardBootstrapService {
  private readonly loaders: SectionLoaders;

  constructor(prisma: PrismaClient, loaders: Partial<SectionLoaders> = {}) {
    const watchlist = new WatchlistService(prisma);
    const portfolio = new PortfolioExposureService(prisma);
    const notifications = new NotificationPreferencesService(prisma);
    const maintenance = new MaintenanceService();
    this.loaders = {
      profile: (userId) => getUserProfileSummary(prisma, userId),
      watchlist: async (userId) => ({ watchedArenaIds: await watchlist.list(userId) }),
      portfolio: (userId) => portfolio.getPortfolioExposure(userId),
      notifications: (userId) => notifications.getPreferences(userId),
      platform: () => maintenance.getStatus(),
      ...loaders,
    };
  }

  async compose(userId: string): Promise<DashboardBootstrapResponse> {
    const requestId = randomUUID();
    const generatedAtMs = Date.now();

    let serverTime: DashboardBootstrapResponse["serverTime"] = null;
    let serverTimeError: string | undefined;
    try {
      serverTime = issueSignedServerTime(generatedAtMs);
    } catch {
      // Keyring unavailable — degrade the envelope, never the request.
      serverTimeError = "SERVER_TIME_UNAVAILABLE";
    }

    const ledgerSequence = await this.resolveLedgerSequence();
    const names = Object.keys(SECTION_POLICIES) as SectionName[];
    const results = await Promise.all(
      names.map((name) => {
        // All sections start together and share one deadline.
        const remaining = generatedAtMs + TOTAL_BUDGET_MS - Date.now();
        const waitMs = Math.max(0, Math.min(SECTION_POLICIES[name].budgetMs, remaining));
        return this.runSection(name, userId, ledgerSequence, waitMs);
      }),
    );
    const sections = Object.fromEntries(
      names.map((name, i) => [name, results[i]]),
    ) as unknown as Sections;

    const outcome = results.every((section) => section.state === "ok") ? "ok" : "partial";
    dashboardBootstrapTotal.inc({ outcome });

    return {
      version: 1,
      requestId,
      serverTime,
      ...(serverTimeError ? { serverTimeError } : {}),
      configRevision: computeConfigRevision(),
      ledgerSequence,
      generatedAtMs,
      outcome,
      sections,
    };
  }

  /** One section, waiting for its full load — the lazy fetch for pending ones. */
  async getSection<Name extends SectionName>(userId: string, name: Name): Promise<Sections[Name]> {
    const ledger = await this.resolveLedgerSequence();
    const section = await this.runSection(name, userId, ledger, SECTION_POLICIES[name].timeoutMs);
    return section as Sections[Name];
  }

  private async runSection(
    name: SectionName,
    userId: string,
    ledger: number | null,
    waitMs: number,
  ): Promise<BootstrapSection<unknown>> {
    const start = Date.now();
    const key = SECTION_POLICIES[name].scope === "public" ? `public:${name}` : `${userId}:${name}`;

    const cached = sectionCache.get(key);
    if (cached && ledger !== null && cached.ledger === ledger) {
      dashboardBootstrapSectionCache.inc({ section: name, result: "hit" });
      return { state: "ok", data: cached.data, etag: cached.etag, latencyMs: 0, pending: false };
    }

    const load = this.loadSection(name, userId, key, ledger);
    const ready = load.then(
      (entry): BootstrapSection<unknown> => ({
        state: "ok",
        data: entry.data,
        etag: entry.etag,
        latencyMs: Date.now() - start,
        pending: false,
      }),
      (error: Error) => {
        const isTimeout = error instanceof SectionTimeoutError;
        return fallbackSection(key, Date.now() - start, false, {
          reason: isTimeout ? "timeout" : "error",
          code: isTimeout ? "SECTION_TIMEOUT" : "SECTION_ERROR",
          message: error.message,
        });
      },
    );

    return within(ready, waitMs, () => {
      dashboardBootstrapSectionFailures.inc({ section: name, reason: "timeout" });
      return fallbackSection(key, Date.now() - start, true, {
        reason: "timeout",
        code: "SECTION_PENDING",
        message: "section is still loading",
      });
    });
  }

  /** Single-flight load per (section key, ledger); caches and measures the result. */
  private loadSection(
    name: SectionName,
    userId: string,
    key: string,
    ledger: number | null,
  ): Promise<CachedSection> {
    const flightKey = `${key}@${ledger}`;
    const running = inFlight.get(flightKey);
    if (running) {
      dashboardBootstrapSectionCache.inc({ section: name, result: "coalesced" });
      return running;
    }
    dashboardBootstrapSectionCache.inc({ section: name, result: "miss" });

    const start = Date.now();
    const observe = (state: string) =>
      dashboardBootstrapSectionDuration.observe({ section: name, state }, (Date.now() - start) / 1000);
    const { timeoutMs } = SECTION_POLICIES[name];
    // Promise.resolve().then turns a synchronous throw into a rejection, so one
    // broken section can never reject the composition.
    const source: Promise<unknown> = Promise.resolve().then<unknown>(() => this.loaders[name](userId));

    const load = within(source, timeoutMs, () => {
      throw new SectionTimeoutError(timeoutMs);
    })
      .then(
        (data) => {
          const entry = { data, etag: generateETag(JSON.stringify(data)), cachedAt: Date.now(), ledger };
          remember(key, entry);
          observe("ok");
          return entry;
        },
        (error: unknown) => {
          observe("unavailable");
          dashboardBootstrapSectionFailures.inc({
            section: name,
            reason: error instanceof SectionTimeoutError ? "timeout" : "error",
          });
          throw error instanceof Error ? error : new Error(String(error));
        },
      )
      .finally(() => inFlight.delete(flightKey));

    inFlight.set(flightKey, load);
    return load;
  }

  /** Never spends more than LEDGER_WAIT_MS; a late read still warms the ledger clock. */
  private resolveLedgerSequence(): Promise<number | null> {
    const read = getCurrentLedgerSequence().catch(() => null);
    return within<number | null>(read, LEDGER_WAIT_MS, () => null);
  }
}

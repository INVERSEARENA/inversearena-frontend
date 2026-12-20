/**
 * Vault shortfall and liability drift monitor — issue #1637.
 *
 * Periodically compares each arena vault's on-chain balance against its
 * total outstanding liabilities (unpaid withdrawals + pending payouts).
 * A coverage ratio below 1.0 means the vault is insolvent: it cannot pay
 * all its obligations from its current balance.
 *
 * Events ingested:
 *   - `short`                  emitted by the rwa-adapter when a withdrawal
 *                              cannot be paid in full.
 *   - `vault_balance_decreased` emitted by the arena contract when the vault
 *                              balance drops below a configured floor.
 *
 * Alert behaviour:
 *   - coverage < WARN_THRESHOLD  → Sentry warning + metric update
 *   - coverage < CRIT_THRESHOLD  → Sentry error  + metric update
 *   - Duplicate alerts within DEDUP_WINDOW_MS are suppressed.
 */

import { Gauge, Counter } from "prom-client";
import { register } from "../utils/metrics";
import { logger, reportErrorToSentry } from "../utils/logger";
import { env } from "../config/env";
import { AuditLogModel } from "../repositories/mongoModels";

// �"?�"? Configurable thresholds �"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?

const WARN_THRESHOLD = parseFloat(env.VAULT_WARN_COVERAGE_RATIO ?? "1.05");
const CRIT_THRESHOLD = parseFloat(env.VAULT_CRIT_COVERAGE_RATIO ?? "1.00");
const DEDUP_WINDOW_MS = parseInt(env.VAULT_ALERT_DEDUP_MS ?? "300000", 10); // 5 min
const CHECK_INTERVAL_MS = parseInt(env.VAULT_CHECK_INTERVAL_MS ?? "60000", 10); // 1 min

// ── Prometheus metrics ─────────────────────────────────────────────────────────

export const vaultCoverageRatio = new Gauge({
  name: "vault_coverage_ratio",
  help: "Vault balance divided by total liabilities (1.0 = fully solvent)",
  labelNames: ["arena_id"],
  registers: [register],
});

export const vaultShortfallEventsTotal = new Counter({
  name: "vault_shortfall_events_total",
  help: "Total number of shortfall events ingested",
  labelNames: ["arena_id", "event_type"],
  registers: [register],
});

export const vaultShortfallAlertsTotal = new Counter({
  name: "vault_shortfall_alerts_total",
  help: "Total number of shortfall alerts dispatched",
  labelNames: ["arena_id", "severity"],
  registers: [register],
});

// #1901: cover proposals the ops CLI can execute against the reserve contract.
export const vaultShortfallCoverProposedAtomic = new Gauge({
  name: "vault_shortfall_cover_proposed_atomic",
  help: "Shortfall amount proposed for reserve cover, in stake-token atomic units",
  labelNames: ["arena_id", "capped_by"],
  registers: [register],
});

export const vaultSolvencyReadFailuresTotal = new Counter({
  name: "vault_solvency_read_failures_total",
  help: "Total number of unreadable vault balance errors",
  labelNames: ["arena_id"],
  registers: [register],
});

// ── Types ──────────────────────────────────────────────────────────────────────

export interface VaultSolvencySnapshot {
  arenaId: string;
  balance: bigint | null;
  liabilities: bigint;
  coverageRatio: number | null;
  status: "solvent" | "insolvent" | "unknown";
  checkedAt: Date;
}

export interface ShortfallEvent {
  type: "short" | "vault_balance_decreased";
  arenaId: string;
  amount?: bigint;
  timestamp: Date;
}

/**
 * A reserve-cover proposal (#1901).
 *
 * The worker never executes covers itself: it computes the exact amount that
 * would make one arena's settlement pool whole, capped by the same per-arena
 * and per-day limits the on-chain reserve enforces, and records it. Operators
 * review the proposal and execute it through the ops CLI's `vault cover`
 * command, which dry-runs against the contract before submitting.
 */
export interface ShortfallCoverProposal {
  arenaId: string;
  /** liabilities - balance; positive only for insolvent arenas. */
  shortfallAtomic: string;
  /** shortfall clamped by the per-arena and per-day caps. */
  proposedCoverAtomic: string;
  cappedBy: "none" | "per_arena_cap" | "per_day_cap" | "reserve_balance";
  proposedAt: string;
}

export interface CoverCapConfig {
  perArenaCapAtomic: bigint;
  perDayCapAtomic: bigint;
  /** Tracked on-chain reserve balance; proposals clamp to what is fundable. */
  reserveBalanceAtomic?: bigint;
}

/** Cover caps from the environment; zero disables proposals, never caps them open-ended. */
export function coverCapConfig(): CoverCapConfig {
  return {
    perArenaCapAtomic: BigInt(env.VAULT_COVER_PER_ARENA_CAP_ATOMIC ?? "0"),
    perDayCapAtomic: BigInt(env.VAULT_COVER_PER_DAY_CAP_ATOMIC ?? "0"),
  };
}

/**
 * Propose the cover amount for one snapshot (#1901).
 *
 * Returns null if the snapshot status is "unknown" (unreadable balance) or
 * if there is no shortfall. Cap precedence: per-arena cap first (the arena's
 * lifetime bound), then the per-day cap, then the reserve's funded balance.
 * A shortfall arena with no caps configured still gets a proposal clamped to
 * the shortfall itself, so the reserve contract's own guards stay the
 * authoritative limit.
 */
export function proposeCoverAmount(
  snapshot: VaultSolvencySnapshot,
  caps: CoverCapConfig = coverCapConfig(),
  coveredTodayAtomic: bigint = 0n,
): ShortfallCoverProposal | null {
  // Never propose covers for unknown snapshots (unreadable balance).
  if (snapshot.status === "unknown") {
    return null;
  }

  // balance and coverageRatio are guaranteed non-null when status != "unknown"
  const balance = snapshot.balance!;
  const shortfall = snapshot.liabilities - balance;
  if (shortfall <= 0n) return null;

  let proposed = shortfall;
  let cappedBy: ShortfallCoverProposal["cappedBy"] = "none";
  if (caps.perArenaCapAtomic > 0n && proposed > caps.perArenaCapAtomic) {
    proposed = caps.perArenaCapAtomic;
    cappedBy = "per_arena_cap";
  }
  if (caps.perDayCapAtomic > 0n) {
    const dayHeadroom = caps.perDayCapAtomic - coveredTodayAtomic;
    if (proposed > dayHeadroom) {
      proposed = dayHeadroom > 0n ? dayHeadroom : 0n;
      cappedBy = "per_day_cap";
    }
  }
  if (
    caps.reserveBalanceAtomic !== undefined &&
    proposed > caps.reserveBalanceAtomic
  ) {
    proposed = caps.reserveBalanceAtomic > 0n ? caps.reserveBalanceAtomic : 0n;
    cappedBy = "reserve_balance";
  }

  return {
    arenaId: snapshot.arenaId,
    shortfallAtomic: shortfall.toString(),
    proposedCoverAtomic: proposed.toString(),
    cappedBy,
    proposedAt: snapshot.checkedAt.toISOString(),
  };
}

// ── Deduplication state ────────────────────────────────────────────────────────

const lastAlertAt = new Map<string, number>();

function shouldAlert(key: string): boolean {
  const now = Date.now();
  const last = lastAlertAt.get(key) ?? 0;
  if (now - last < DEDUP_WINDOW_MS) return false;
  lastAlertAt.set(key, now);
  return true;
}

// ── Core solvency check ────────────────────────────────────────────────────────

export function computeCoverageRatio(
  balance: bigint,
  liabilities: bigint,
): number {
  if (liabilities === 0n) return Infinity;
  return Number(balance) / Number(liabilities);
}

export function evaluateSolvency(snapshot: VaultSolvencySnapshot): void {
  const { arenaId, status, coverageRatio } = snapshot;

  // For unknown snapshots, raise an alert and do not update metrics
  if (status === "unknown") {
    const key = `unknown:${arenaId}`;
    if (shouldAlert(key)) {
      vaultSolvencyReadFailuresTotal.inc({ arena_id: arenaId });
      logger.error(
        { arenaId, status },
        "ALERT: vault balance unreadable — cannot determine solvency",
      );
      reportErrorToSentry(
        new Error(`Vault ${arenaId} balance unreadable: solvency_read_failed`),
        { arenaId, status },
      );
    }
    return;
  }

  // coverageRatio is guaranteed non-null for solvent/insolvent statuses
  const ratio = coverageRatio!;
  vaultCoverageRatio.set({ arena_id: arenaId }, ratio);

  if (ratio < CRIT_THRESHOLD) {
    const key = `crit:${arenaId}`;
    if (shouldAlert(key)) {
      vaultShortfallAlertsTotal.inc({
        arena_id: arenaId,
        severity: "critical",
      });
      logger.error(
        {
          arenaId,
          coverageRatio: ratio,
          balance: snapshot.balance,
          liabilities: snapshot.liabilities,
        },
        "CRITICAL: vault coverage ratio below 1.0 — vault is insolvent",
      );
      reportErrorToSentry(
        new Error(`Vault ${arenaId} insolvent: coverage=${ratio.toFixed(4)}`),
        {
          arenaId,
          coverageRatio: ratio,
          balance: snapshot.balance?.toString(),
        },
      );
    }
  } else if (ratio < WARN_THRESHOLD) {
    const key = `warn:${arenaId}`;
    if (shouldAlert(key)) {
      vaultShortfallAlertsTotal.inc({ arena_id: arenaId, severity: "warning" });
      logger.warn(
        { arenaId, coverageRatio: ratio },
        "WARNING: vault coverage ratio below warning threshold",
      );
    }
  }
}

// ── Event ingestion ────────────────────────────────────────────────────────────

export function ingestShortfallEvent(event: ShortfallEvent): void {
  vaultShortfallEventsTotal.inc({
    arena_id: event.arenaId,
    event_type: event.type,
  });

  logger.warn(
    { event },
    `Shortfall event received: ${event.type} for arena ${event.arenaId}`,
  );
}

// ── Periodic solvency check job ────────────────────────────────────────────────

/** Latest cover proposal per arena, for the ops CLI runbook and the alert payload. */
const latestCoverProposals = new Map<string, ShortfallCoverProposal>();

/** Read the outstanding cover proposals (#1901). The ops CLI's `vault cover` consumes the same numbers. */
export function getLatestCoverProposals(): ShortfallCoverProposal[] {
  return [...latestCoverProposals.values()];
}

export class VaultShortfallWorker {
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly fetchSnapshots: () => Promise<VaultSolvencySnapshot[]>,
    private readonly readReserveState?: () => Promise<{
      balanceAtomic: bigint;
      coveredTodayAtomic: bigint;
    }>,
  ) {}

  start(): void {
    if (this.timer) return;
    logger.info("VaultShortfallWorker: starting periodic solvency checks");
    this.timer = setInterval(() => void this.runCheck(), CHECK_INTERVAL_MS);
    void this.runCheck(); // run immediately on start
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async runCheck(): Promise<void> {
    try {
      const snapshots = await this.fetchSnapshots();
      const reserveState = this.readReserveState
        ? await this.readReserveState().catch(() => undefined)
        : undefined;
      const caps: CoverCapConfig = {
        ...coverCapConfig(),
        ...(reserveState
          ? { reserveBalanceAtomic: reserveState.balanceAtomic }
          : {}),
      };
      const coveredToday = reserveState?.coveredTodayAtomic ?? 0n;

      for (const snapshot of snapshots) {
        evaluateSolvency(snapshot);

        const proposal = proposeCoverAmount(snapshot, caps, coveredToday);
        if (!proposal) continue;
        latestCoverProposals.set(snapshot.arenaId, proposal);
        vaultShortfallCoverProposedAtomic.set(
          { arena_id: snapshot.arenaId, capped_by: proposal.cappedBy },
          Number(proposal.proposedCoverAtomic),
        );
        // Every proposal is auditable: the reserve contract emits its own
        // COVER event at execution time, so the pair is fully traceable.
        await AuditLogModel.create({
          adminId: "vaultShortfallWorker",
          actor: { type: "system", id: "vaultShortfallWorker" },
          action: "VAULT_SHORTFALL_COVER_PROPOSED",
          resourceType: "arena",
          resourceId: snapshot.arenaId,
          status: "success",
          metadata: {
            shortfallAtomic: proposal.shortfallAtomic,
            proposedCoverAtomic: proposal.proposedCoverAtomic,
            cappedBy: proposal.cappedBy,
            coverageRatio: snapshot.coverageRatio,
          },
        }).catch((error: unknown) => {
          logger.error(
            { arenaId: snapshot.arenaId, error },
            "VaultShortfallWorker: failed to audit-log cover proposal",
          );
        });
      }
      logger.debug(
        { count: snapshots.length },
        "VaultShortfallWorker: solvency check complete",
      );
    } catch (err) {
      logger.error({ err }, "VaultShortfallWorker: solvency check failed");
      reportErrorToSentry(err instanceof Error ? err : new Error(String(err)));
    }
  }
}

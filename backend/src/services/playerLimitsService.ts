/**
 * Responsible-play player limits (#1902).
 *
 * One row per user (shared across every wallet belonging to that user) holds
 * the configured limits. Spend is recorded in an append-only ledger and
 * evaluated over calendar UTC windows: daily (UTC 00:00–23:59), weekly
 * (Monday–Sunday UTC), monthly (1st–last of month UTC). Window rollover
 * never depends on a timezone or a background job. Decreases take effect
 * immediately; increases are staged behind a cooling-off period.
 */

import type { PrismaClient } from "@prisma/client";
import { env } from "../config/env";
import { AuditLogModel } from "../repositories/mongoModels";
import { prisma } from "../db/prisma";
import { logger } from "../utils/logger";

export type AtomicMap = Record<string, string>;

export interface PlayerLimitInput {
  dailySpendAtomic?: AtomicMap;
  weeklySpendAtomic?: AtomicMap;
  monthlySpendAtomic?: AtomicMap;
  maxConcurrentArenas?: number | null;
  selfExclusionUntil?: string | null;
  sessionReminderMinutes?: number | null;
}

export interface PendingIncrease {
  window: "daily" | "weekly" | "monthly";
  asset: string;
  amountAtomic: string;
  executeAfter: string;
}

export interface PlayerLimitsView {
  userId: string;
  dailyLimitAtomic: AtomicMap;
  weeklyLimitAtomic: AtomicMap;
  monthlyLimitAtomic: AtomicMap;
  maxConcurrentArenas: number | null;
  selfExclusionUntil: string | null;
  excluded: boolean;
  sessionReminderMinutes: number | null;
  pendingIncreases: PendingIncrease[];
}

export interface LimitCheckDetails {
  reason:
    | "SELF_EXCLUDED"
    | "MAX_CONCURRENT_ARENAS"
    | "DAILY_SPEND"
    | "WEEKLY_SPEND"
    | "MONTHLY_SPEND";
  asset?: string;
  spentAtomic?: string;
  requestedAtomic?: string;
  limitAtomic?: string;
  remainingAtomic?: string;
  windowStart?: string;
  activeArenas?: number;
  maxConcurrentArenas?: number;
  selfExclusionUntil?: string;
}

/** Typed gate error. `.status`/`.code` are preserved by the global error handler. */
export class PlayerLimitError extends Error {
  readonly status = 409;
  readonly code = "LIMIT_EXCEEDED";

  constructor(
    readonly userId: string,
    readonly details: LimitCheckDetails,
  ) {
    super(`Player limit exceeded: ${details.reason}`);
    this.name = "PlayerLimitError";
  }
}

export interface PlayerLimitsOptions {
  now?: () => Date;
  /** Cooling-off delay for limit increases (hours). Default 24. */
  increaseCooldownHours?: number;
}

const DEFAULT_COOLDOWN_HOURS = 24;

/** Calendar UTC window start for a given timestamp.
 *
 * Windows are calendar-based (not rolling):
 * - daily: start of day (00:00 UTC)
 * - weekly: Monday 00:00 UTC (Monday = day 1 of week)
 * - monthly: 1st of month 00:00 UTC
 */
export function utcWindowStart(
  now: Date,
  window: "daily" | "weekly" | "monthly",
): Date {
  const start = new Date(now);
  start.setUTCHours(0, 0, 0, 0);
  if (window === "weekly") {
    const day = start.getUTCDay(); // Sunday = 0
    start.setUTCDate(start.getUTCDate() - ((day + 6) % 7)); // Monday
  }
  if (window === "monthly") start.setUTCDate(1);
  return start;
}

function parseAtomicMap(value: unknown): AtomicMap {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const result: AtomicMap = {};
  for (const [asset, amount] of Object.entries(
    value as Record<string, unknown>,
  )) {
    try {
      result[asset] = BigInt(String(amount)).toString();
    } catch {
      // Ignore malformed entries; never interpret them as unlimited.
    }
  }
  return result;
}

export class PlayerLimitsService {
  private readonly now: () => Date;
  private readonly cooldownMs: number;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly options: PlayerLimitsOptions = {},
  ) {
    this.now = options.now ?? (() => new Date());
    const hours =
      options.increaseCooldownHours ??
      Number(
        env.PLAYER_LIMITS_INCREASE_COOLDOWN_HOURS ?? DEFAULT_COOLDOWN_HOURS,
      );
    this.cooldownMs = Math.max(0, hours) * 60 * 60 * 1000;
  }

  private async getOrCreate(userId: string) {
    const existing = await this.prisma.playerLimits.findUnique({
      where: { userId },
    });
    if (existing) return existing;
    return this.prisma.playerLimits.create({ data: { userId } });
  }

  async getLimits(userId: string): Promise<PlayerLimitsView> {
    const limits = await this.getOrCreate(userId);
    const now = this.now();
    const until = limits.selfExclusionUntil;
    return {
      userId,
      dailyLimitAtomic: parseAtomicMap(limits.dailyLimitAtomic),
      weeklyLimitAtomic: parseAtomicMap(limits.weeklyLimitAtomic),
      monthlyLimitAtomic: parseAtomicMap(limits.monthlyLimitAtomic),
      maxConcurrentArenas: limits.maxConcurrentArenas,
      selfExclusionUntil: until ? until.toISOString() : null,
      excluded: Boolean(until && until > now),
      sessionReminderMinutes: limits.sessionReminderMinutes,
      pendingIncreases: Array.isArray(limits.pendingIncreases)
        ? (limits.pendingIncreases as unknown as PendingIncrease[])
        : [],
    };
  }

  /** Remaining budget per window for an asset; null means no configured limit. */
  async getRemainingBudget(
    userId: string,
    asset: string,
  ): Promise<{
    daily: string | null;
    weekly: string | null;
    monthly: string | null;
  }> {
    const limits = await this.getLimits(userId);
    const spends = await this.getSpends(userId, asset);
    const remaining = (
      limitAtomic: string | undefined,
      spentAtomic: string,
    ): string | null => {
      if (limitAtomic === undefined) return null;
      const left = BigInt(limitAtomic) - BigInt(spentAtomic);
      return (left > 0n ? left : 0n).toString();
    };
    return {
      daily: remaining(limits.dailyLimitAtomic[asset], spends.daily),
      weekly: remaining(limits.weeklyLimitAtomic[asset], spends.weekly),
      monthly: remaining(limits.monthlyLimitAtomic[asset], spends.monthly),
    };
  }

  private async getSpends(
    userId: string,
    asset: string,
  ): Promise<{
    daily: string;
    weekly: string;
    monthly: string;
    dailyStart: Date;
    weeklyStart: Date;
    monthlyStart: Date;
  }> {
    const now = this.now();
    const dailyStart = utcWindowStart(now, "daily");
    const weeklyStart = utcWindowStart(now, "weekly");
    const monthlyStart = utcWindowStart(now, "monthly");

    // Query from the earliest window start to capture all relevant entries.
    // E.g., if today is Thursday and the week started on Monday of the previous month,
    // we must fetch from that Monday, not from this month's first day.
    const queryStart = new Date(
      Math.min(
        dailyStart.getTime(),
        weeklyStart.getTime(),
        monthlyStart.getTime(),
      ),
    );

    const [entries, activeReservations] = await Promise.all([
      this.prisma.playerSpendEntry.findMany({
        where: { userId, asset, createdAt: { gte: queryStart } },
        select: { amountAtomic: true, createdAt: true },
      }),
      this.prisma.playerSpendReservation.findMany({
        where: { userId, asset, expiresAt: { gt: now } },
        select: { amountAtomic: true, createdAt: true },
      }),
    ]);

    let daily = 0n;
    let weekly = 0n;
    let monthly = 0n;
    for (const entry of entries) {
      if (entry.createdAt >= monthlyStart) monthly += entry.amountAtomic;
      if (entry.createdAt >= weeklyStart) weekly += entry.amountAtomic;
      if (entry.createdAt >= dailyStart) daily += entry.amountAtomic;
    }
    // Include active reservations in spend totals
    for (const reservation of activeReservations) {
      if (reservation.createdAt >= monthlyStart)
        monthly += reservation.amountAtomic;
      if (reservation.createdAt >= weeklyStart)
        weekly += reservation.amountAtomic;
      if (reservation.createdAt >= dailyStart)
        daily += reservation.amountAtomic;
    }
    return {
      daily: daily.toString(),
      weekly: weekly.toString(),
      monthly: monthly.toString(),
      dailyStart,
      weeklyStart,
      monthlyStart,
    };
  }

  async countActiveArenas(userId: string): Promise<number> {
    type Row = { count: number | bigint | string };
    const rows = await this.prisma.$queryRaw<Row[]>`
      SELECT COUNT(DISTINCT r.arena_id)::int AS count
      FROM rounds r
      CROSS JOIN LATERAL jsonb_array_elements(COALESCE(r.metadata->'playerChoices', '[]'::jsonb)) AS c(choice)
      WHERE r.state IN ('OPEN', 'CLOSED') AND c->>'userId' = ${userId}
    `;
    return Number(rows[0]?.count ?? 0);
  }

  /**
   * Create an atomic reservation to guard against concurrent join intents.
   * Returns the reservation; throws PlayerLimitError if limits exceeded.
   * Idempotent: resuming with the same intentId returns existing reservation.
   */
  async reserveSpend(params: {
    userId: string;
    intentId: string;
    arenaId: string;
    asset: string;
    amountAtomic: bigint | string;
    expiresAt: Date;
  }): Promise<{ reserved: true }> {
    const { userId, intentId, arenaId, asset, expiresAt } = params;
    const amountAtomic = BigInt(params.amountAtomic);
    const limits = await this.getLimits(userId);
    const now = this.now();

    if (
      limits.selfExclusionUntil &&
      new Date(limits.selfExclusionUntil) > now
    ) {
      throw new PlayerLimitError(userId, {
        reason: "SELF_EXCLUDED",
        selfExclusionUntil: limits.selfExclusionUntil,
      });
    }

    const spends = await this.getSpends(userId, asset);
    const windows = [
      {
        name: "daily" as const,
        limit: limits.dailyLimitAtomic[asset],
        spent: spends.daily,
      },
      {
        name: "weekly" as const,
        limit: limits.weeklyLimitAtomic[asset],
        spent: spends.weekly,
      },
      {
        name: "monthly" as const,
        limit: limits.monthlyLimitAtomic[asset],
        spent: spends.monthly,
      },
    ];
    for (const window of windows) {
      if (window.limit === undefined) continue;
      const limitAtomic = BigInt(window.limit);
      const spentAtomic = BigInt(window.spent);
      if (spentAtomic + amountAtomic > limitAtomic) {
        throw new PlayerLimitError(userId, {
          reason:
            `${window.name.toUpperCase()}_SPEND` as LimitCheckDetails["reason"],
          asset,
          spentAtomic: window.spent,
          requestedAtomic: amountAtomic.toString(),
          limitAtomic: window.limit,
          remainingAtomic: (limitAtomic - spentAtomic > 0n
            ? limitAtomic - spentAtomic
            : 0n
          ).toString(),
          windowStart: utcWindowStart(now, window.name).toISOString(),
        });
      }
    }

    // Create or reuse the reservation (upsert by intentId).
    await this.prisma.playerSpendReservation.upsert({
      where: { intentId },
      update: {},
      create: { userId, intentId, arenaId, asset, amountAtomic, expiresAt },
    });

    return { reserved: true };
  }

  /**
   * Release a reservation (on intent expiry or failure).
   */
  async releaseReservation(intentId: string): Promise<void> {
    await this.prisma.playerSpendReservation.deleteMany({
      where: { intentId },
    });
  }

  /**
   * Convert a reservation to a confirmed spend entry. Called after intent confirms on-chain.
   */
  async confirmSpend(params: {
    userId: string;
    intentId: string;
    arenaId: string;
    asset: string;
    amountAtomic: bigint | string;
  }): Promise<void> {
    const { userId, arenaId, asset, amountAtomic, intentId } = params;

    // Record the spend (idempotent: upsert by arenaId).
    await this.prisma.playerSpendEntry.upsert({
      where: { userId_arenaId: { userId, arenaId } },
      update: {},
      create: { userId, arenaId, asset, amountAtomic },
    });

    // Release the reservation.
    await this.releaseReservation(intentId);
  }

  /**
   * Authoritative join gate. Throws `PlayerLimitError` with details before a
   * join intent is issued. On success the spend is recorded once per arena, so
   * intent retries cannot double-count.
   */
  async assertJoinAllowed(params: {
    userId: string;
    arenaId: string;
    asset: string;
    amountAtomic: bigint | string;
    activeArenas?: number;
  }): Promise<{
    remaining: Awaited<ReturnType<PlayerLimitsService["getRemainingBudget"]>>;
  }> {
    const { userId, arenaId, asset } = params;
    const amountAtomic = BigInt(params.amountAtomic);
    const limits = await this.getLimits(userId);
    const now = this.now();

    if (
      limits.selfExclusionUntil &&
      new Date(limits.selfExclusionUntil) > now
    ) {
      throw new PlayerLimitError(userId, {
        reason: "SELF_EXCLUDED",
        selfExclusionUntil: limits.selfExclusionUntil,
      });
    }

    const activeArenas =
      params.activeArenas ?? (await this.countActiveArenas(userId));
    if (
      limits.maxConcurrentArenas !== null &&
      activeArenas >= limits.maxConcurrentArenas
    ) {
      throw new PlayerLimitError(userId, {
        reason: "MAX_CONCURRENT_ARENAS",
        activeArenas,
        maxConcurrentArenas: limits.maxConcurrentArenas,
      });
    }

    const spends = await this.getSpends(userId, asset);
    const windows = [
      {
        name: "daily" as const,
        limit: limits.dailyLimitAtomic[asset],
        spent: spends.daily,
      },
      {
        name: "weekly" as const,
        limit: limits.weeklyLimitAtomic[asset],
        spent: spends.weekly,
      },
      {
        name: "monthly" as const,
        limit: limits.monthlyLimitAtomic[asset],
        spent: spends.monthly,
      },
    ];
    for (const window of windows) {
      if (window.limit === undefined) continue;
      const limitAtomic = BigInt(window.limit);
      const spentAtomic = BigInt(window.spent);
      if (spentAtomic + amountAtomic > limitAtomic) {
        throw new PlayerLimitError(userId, {
          reason:
            `${window.name.toUpperCase()}_SPEND` as LimitCheckDetails["reason"],
          asset,
          spentAtomic: window.spent,
          requestedAtomic: amountAtomic.toString(),
          limitAtomic: window.limit,
          remainingAtomic: (limitAtomic - spentAtomic > 0n
            ? limitAtomic - spentAtomic
            : 0n
          ).toString(),
          windowStart: utcWindowStart(now, window.name).toISOString(),
        });
      }
    }

    // Idempotent spend recording: repeated intents for the same arena do not
    // consume budget twice.
    await this.prisma.playerSpendEntry.upsert({
      where: { userId_arenaId: { userId, arenaId } },
      update: {},
      create: { userId, arenaId, asset, amountAtomic },
    });

    return { remaining: await this.getRemainingBudget(userId, asset) };
  }

  /**
   * Apply a settings change. Reductions are immediate; increases are staged
   * until `now + cooldown`. Self-exclusion can only be extended immediately.
   */
  async updateLimits(
    userId: string,
    input: PlayerLimitInput,
  ): Promise<PlayerLimitsView> {
    const current = await this.getLimits(userId);
    const now = this.now();
    const executeAfter = new Date(
      now.getTime() + this.cooldownMs,
    ).toISOString();

    if (input.selfExclusionUntil) {
      const requested = new Date(input.selfExclusionUntil);
      if (Number.isNaN(requested.getTime()))
        throw new Error("Invalid selfExclusionUntil");
      const existing = current.selfExclusionUntil
        ? new Date(current.selfExclusionUntil)
        : null;
      if (existing && existing > now && requested < existing) {
        throw new PlayerLimitError(userId, {
          reason: "SELF_EXCLUDED",
          selfExclusionUntil: current.selfExclusionUntil ?? undefined,
        });
      }
    }

    const staged: PendingIncrease[] = [...current.pendingIncreases];
    const applyMap = (
      field: "dailyLimitAtomic" | "weeklyLimitAtomic" | "monthlyLimitAtomic",
      window: "daily" | "weekly" | "monthly",
      updates: AtomicMap | undefined,
    ): AtomicMap => {
      const effective = { ...current[field] };
      if (!updates) return effective;
      for (const [asset, rawAmount] of Object.entries(updates)) {
        const amount = BigInt(rawAmount);
        if (amount <= 0n) throw new Error(`Invalid limit for ${asset}`);
        const previous =
          effective[asset] !== undefined ? BigInt(effective[asset]) : null;
        if (previous === null || amount <= previous) {
          effective[asset] = amount.toString(); // decreases (and first limit) apply now
        } else {
          staged.push({
            window,
            asset,
            amountAtomic: amount.toString(),
            executeAfter,
          });
        }
      }
      return effective;
    };

    const dailyLimitAtomic = applyMap(
      "dailyLimitAtomic",
      "daily",
      input.dailySpendAtomic,
    );
    const weeklyLimitAtomic = applyMap(
      "weeklyLimitAtomic",
      "weekly",
      input.weeklySpendAtomic,
    );
    const monthlyLimitAtomic = applyMap(
      "monthlyLimitAtomic",
      "monthly",
      input.monthlySpendAtomic,
    );

    let maxConcurrentArenas = current.maxConcurrentArenas;
    if (input.maxConcurrentArenas !== undefined) {
      const value = input.maxConcurrentArenas;
      if (value !== null && (!Number.isInteger(value) || value < 1)) {
        throw new Error(
          "maxConcurrentArenas must be a positive integer or null",
        );
      }
      if (
        value === null ||
        current.maxConcurrentArenas === null ||
        value <= current.maxConcurrentArenas
      ) {
        maxConcurrentArenas = value;
      } else {
        staged.push({
          window: "daily",
          asset: "maxConcurrentArenas",
          amountAtomic: String(value),
          executeAfter,
        });
      }
    }

    await this.prisma.playerLimits.update({
      where: { userId },
      data: {
        dailyLimitAtomic,
        weeklyLimitAtomic,
        monthlyLimitAtomic,
        maxConcurrentArenas,
        selfExclusionUntil: input.selfExclusionUntil
          ? new Date(input.selfExclusionUntil)
          : undefined,
        sessionReminderMinutes: input.sessionReminderMinutes ?? undefined,
        pendingIncreases: staged,
      },
    });

    // Every change is auditable and included in data export via AuditLogModel.
    await AuditLogModel.create({
      adminId: userId,
      actor: { type: "system", id: userId },
      action: "PLAYER_LIMITS_UPDATED",
      resourceType: "player_limits",
      resourceId: userId,
      status: "success",
      metadata: {
        requestedAt: now.toISOString(),
        stagedIncreases: staged.filter((s) => s.executeAfter === executeAfter),
      },
    }).catch((error: unknown) => {
      logger.error(
        { userId, error },
        "Failed to write player limits audit log",
      );
    });

    return this.getLimits(userId);
  }

  /** Commit staged increases once their cooling-off period has elapsed. */
  async applyPendingIncreases(userId: string): Promise<PlayerLimitsView> {
    const limits = await this.getOrCreate(userId);
    const now = this.now();
    const pending = Array.isArray(limits.pendingIncreases)
      ? (limits.pendingIncreases as unknown as PendingIncrease[])
      : [];
    const due = pending.filter((item) => new Date(item.executeAfter) <= now);
    if (due.length === 0) return this.getLimits(userId);

    const effective: Record<
      "dailyLimitAtomic" | "weeklyLimitAtomic" | "monthlyLimitAtomic",
      AtomicMap
    > = {
      dailyLimitAtomic: parseAtomicMap(limits.dailyLimitAtomic),
      weeklyLimitAtomic: parseAtomicMap(limits.weeklyLimitAtomic),
      monthlyLimitAtomic: parseAtomicMap(limits.monthlyLimitAtomic),
    };
    let maxConcurrentArenas = limits.maxConcurrentArenas;
    for (const item of due) {
      if (item.asset === "maxConcurrentArenas") {
        maxConcurrentArenas = Number(item.amountAtomic);
        continue;
      }
      const field = `${item.window}LimitAtomic` as keyof typeof effective;
      effective[field][item.asset] = BigInt(item.amountAtomic).toString();
    }

    await this.prisma.playerLimits.update({
      where: { userId },
      data: {
        ...effective,
        maxConcurrentArenas,
        pendingIncreases: pending.filter(
          (item) => new Date(item.executeAfter) > now,
        ),
      },
    });

    await AuditLogModel.create({
      adminId: userId,
      actor: { type: "system", id: userId },
      action: "PLAYER_LIMITS_INCREASE_APPLIED",
      resourceType: "player_limits",
      resourceId: userId,
      status: "success",
      metadata: { applied: due },
    }).catch(() => undefined);

    return this.getLimits(userId);
  }
}

export const playerLimitsService = new PlayerLimitsService(prisma);

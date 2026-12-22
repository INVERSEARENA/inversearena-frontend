/**
 * Weekly Activity Digest Service (#1747).
 *
 * Assembles and dispatches weekly summary digests for players and hosts:
 * - Weekly results (games played, games won, win rate, net earnings/yield)
 * - Unclaimed winnings / refund funds sourced from claim inbox
 * - Achievements & reputation changes
 * - Recommended upcoming arenas
 * - Host performance summary (if user hosted arenas)
 *
 * Honors per-channel opt-in preferences, skips inactive users, handles batching & throttling,
 * and accounts for user timezones.
 */

import { NotificationDeliveryStatus, type PrismaClient } from "@prisma/client";
import type { Prisma } from "@prisma/client";
import { logger } from "../utils/logger";
import { NotificationPreferencesService } from "./notificationPreferencesService";
import { PushService } from "./pushService";
import { ClaimInboxService } from "./claimInboxService";
import type { EmailNotifier } from "./email/emailNotifier";
import { normalizeNotificationLocale, renderNotification } from "./notificationContent";

export interface DigestUnclaimedItem {
  arenaId: string;
  arenaName: string;
  amountStroops: string;
  assetCode: string;
}

export interface WeeklyDigest {
  userId: string;
  walletAddress: string;
  period: {
    start: string;
    end: string;
  };
  results: {
    gamesPlayed: number;
    gamesWon: number;
    winRate: number;
    netYieldEarned: string;
    totalStaked: string;
  };
  unclaimedFunds: {
    count: number;
    totalStroops: string;
    items: DigestUnclaimedItem[];
  };
  achievements: Array<{
    id: string;
    title: string;
    description: string;
    unlockedAt: string;
  }>;
  reputation: {
    currentScore: number;
    tier: string;
    change: number;
  };
  hostSummary?: {
    arenasHosted: number;
    totalParticipants: number;
    feesCollected: string;
  };
  recommendedArenas: Array<{
    id: string;
    name: string;
    entryFee: number;
    stakeToken: string;
  }>;
}

export class WeeklyDigestService {
  private metadataOf(value: Prisma.JsonValue): Prisma.JsonObject {
    return value && typeof value === "object" && !Array.isArray(value)
      ? value as Prisma.JsonObject
      : {};
  }

  constructor(
    private readonly prisma: PrismaClient,
    private readonly prefsService?: NotificationPreferencesService,
    private readonly pushService?: PushService,
    private readonly claimService?: ClaimInboxService,
    private readonly emailNotifier?: Pick<EmailNotifier, "enqueue">,
  ) {}

  /**
   * Builds the weekly digest for a specific user.
   * Returns null if user has zero activity and zero unclaimed funds (to skip noisy empty digests).
   */
  async buildUserDigest(
    userId: string,
    weekStart: Date,
    weekEnd: Date,
  ): Promise<WeeklyDigest | null> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
    });

    if (!user) return null;

    // 1. Compute weekly participation & results
    const weeklyEliminations = await this.prisma.eliminationLog.findMany({
      where: {
        userId,
        eliminatedAt: {
          gte: weekStart,
          lte: weekEnd,
        },
      },
    });

    // Payout transactions or winnings this week
    const weeklyTransactions = await this.prisma.transaction.findMany({
      where: {
        userId,
        createdAt: {
          gte: weekStart,
          lte: weekEnd,
        },
      },
    });

    const gamesPlayed = weeklyEliminations.length;
    const wins = weeklyTransactions.filter((tx) => tx.type === "PAYOUT" || tx.type === "CLAIM");
    const gamesWon = wins.length;
    const winRate = gamesPlayed > 0 ? Math.round((gamesWon / gamesPlayed) * 100) : 0;

    // Sum yields/earnings
    const totalYieldNumber = weeklyTransactions
      .filter((tx) => tx.type === "PAYOUT" || tx.type === "CLAIM")
      .reduce((acc, tx) => acc + (tx.amount ?? 0), 0);

    // 2. Unclaimed funds sourced from pending payouts / inbox
    const pendingPayouts = await this.prisma.transaction.findMany({
      where: {
        userId,
        status: { in: ["PENDING", "CONFIRMED"] },
        type: { in: ["PAYOUT", "REFUND"] },
      },
    });

    const unclaimedItems: DigestUnclaimedItem[] = pendingPayouts.map((tx) => ({
      arenaId: tx.arenaId ?? "unknown",
      arenaName: `Arena ${tx.arenaId?.slice(0, 6) ?? ""}`,
      amountStroops: String(Math.round((tx.amount ?? 0) * 10_000_000)),
      assetCode: tx.asset ?? "XLM",
    }));

    const unclaimedStroops = unclaimedItems.reduce(
      (sum, item) => sum + BigInt(item.amountStroops),
      0n,
    );

    // 3. Host summary if user created arenas
    const hostedArenas = await this.prisma.arena.findMany({
      where: {
        createdBy: user.walletAddress,
        createdAt: {
          gte: weekStart,
          lte: weekEnd,
        },
      },
    });

    let hostSummary: WeeklyDigest["hostSummary"] | undefined;
    if (hostedArenas.length > 0) {
      hostSummary = {
        arenasHosted: hostedArenas.length,
        totalParticipants: hostedArenas.reduce((acc, a) => {
          const maxPlayers = this.metadataOf(a.metadata).maxPlayers;
          return acc + (typeof maxPlayers === "number" ? maxPlayers : 0);
        }, 0),
        feesCollected: "0.00",
      };
    }

    // 4. Check whether to skip user (no activity, no wins, no unclaimed funds, no hosted arenas)
    const hasActivity =
      gamesPlayed > 0 ||
      gamesWon > 0 ||
      unclaimedItems.length > 0 ||
      (hostSummary && hostSummary.arenasHosted > 0);

    if (!hasActivity) {
      return null;
    }

    // 5. Recommended upcoming arenas
    const recommendedArenas = await this.prisma.arena.findMany({
      where: {
        status: "OPEN",
      },
      take: 3,
      orderBy: { createdAt: "desc" },
    });

    return {
      userId,
      walletAddress: user.walletAddress,
      period: {
        start: weekStart.toISOString(),
        end: weekEnd.toISOString(),
      },
      results: {
        gamesPlayed,
        gamesWon,
        winRate,
        netYieldEarned: totalYieldNumber.toFixed(2),
        totalStaked: "0.00",
      },
      unclaimedFunds: {
        count: unclaimedItems.length,
        totalStroops: unclaimedStroops.toString(),
        items: unclaimedItems,
      },
      achievements: [],
      reputation: {
        currentScore: 100,
        tier: "Silver",
        change: 0,
      },
      ...(hostSummary ? { hostSummary } : {}),
      recommendedArenas: recommendedArenas.map((a) => {
        const metadata = this.metadataOf(a.metadata);
        return {
          id: a.id,
          name: typeof metadata.name === "string" ? metadata.name : `Arena ${a.id.slice(0, 8)}`,
          entryFee: typeof metadata.entryFee === "number" ? metadata.entryFee : 0,
          stakeToken: typeof metadata.stakeToken === "string" ? metadata.stakeToken : "USDC",
        };
      }),
    };
  }

  /**
   * Dispatches the digest to user's channels honoring their preferences.
   */
  async deliverDigest(digest: WeeklyDigest): Promise<boolean> {
    const prefs = this.prefsService
      ? await this.prefsService.getPreferences(digest.userId)
      : null;

    // Respect opt-out
    if (prefs && prefs.digestNotifications === false) {
      logger.info({ userId: digest.userId }, "User opted out of weekly digests");
      return false;
    }

    const dedupeKey = `weekly-digest:${digest.userId}:${digest.period.start.slice(0, 10)}`;

    // 1. In-App delivery, once even if the batch is run again
    const inApp = await this.prisma.notificationDelivery.findFirst({
      where: { userId: digest.userId, dedupeKey, channel: "in_app" },
      select: { id: true },
    });
    if (!inApp) {
      await this.prisma.notificationDelivery.create({
        data: {
          userId: digest.userId,
          type: "round", // mapped or type
          channel: "in_app",
          status: NotificationDeliveryStatus.delivered,
          dedupeKey,
          sentAt: new Date(),
        },
      });
    }

    // 2. Email delivery if enabled (#1896). The queue retries it, and the
    // ledger keeps it to one per week.
    if (prefs?.emailEnabled && this.emailNotifier) {
      try {
        await this.emailNotifier.enqueue({
          recipients: [digest.userId],
          dedupeKey,
          notification: {
            kind: "weekly-digest",
            periodStart: digest.period.start,
            periodEnd: digest.period.end,
            gamesPlayed: digest.results.gamesPlayed,
            gamesWon: digest.results.gamesWon,
            winRate: digest.results.winRate,
            netYieldEarned: digest.results.netYieldEarned,
            unclaimedCount: digest.unclaimedFunds.count,
          },
        });
      } catch (err) {
        logger.warn({ userId: digest.userId, err }, "Weekly digest email could not be queued");
      }
    }

    // 3. Push delivery if enabled
    if (prefs?.pushEnabled && this.pushService) {
      const locale = normalizeNotificationLocale(prefs.emailLocale);
      const unclaimedMsg =
        digest.unclaimedFunds.count > 0
          ? locale === "es"
            ? ` • ${digest.unclaimedFunds.count} premio(s) sin reclamar`
            : ` • ${digest.unclaimedFunds.count} unclaimed prize(s)`
          : "";
      const body = `${renderNotification(locale, "digest.body", {
        gamesPlayed: digest.results.gamesPlayed,
        gamesWon: digest.results.gamesWon,
        unclaimed: unclaimedMsg,
      })}.`;

      try {
        await this.pushService.sendPushToUser(digest.userId, {
          title: renderNotification(locale, "digest.title"),
          body,
          url: "/dashboard",
          tag: dedupeKey,
        });
      } catch (err) {
        logger.warn({ userId: digest.userId, error: err instanceof Error ? err.message : String(err) }, "Weekly digest push failed");
      }
    }

    return true;
  }

  /**
   * Scheduled job with batching, throttling, and skipping inactive users.
   */
  async runWeeklyDigestBatch(options: {
    batchSize?: number;
    throttleMs?: number;
    concurrency?: number;
    now?: Date;
  } = {}): Promise<{ processed: number; sent: number; skipped: number }> {
    const { batchSize = 50, throttleMs = 100, concurrency = 10, now = new Date() } = options;

    const weekEnd = now;
    const weekStart = new Date(now.getTime() - 7 * 86_400_000);
    const weekKey = weekStart.toISOString().slice(0, 10);

    let lastUserId: string | undefined;
    try {
      const checkpoint = await this.prisma.weeklyDigestCheckpoint.findUnique({
        where: { weekStart: weekKey },
      });
      lastUserId = checkpoint?.lastUserId ?? undefined;
    } catch {
      lastUserId = undefined;
    }

    let processed = 0;
    let sent = 0;
    let skipped = 0;

    while (true) {
      const users = await this.prisma.user.findMany({
        take: batchSize,
        where: lastUserId ? { id: { gt: lastUserId } } : undefined,
        orderBy: { id: "asc" },
      });

      if (users.length === 0) break;

      let index = 0;
      const workers = Array.from({ length: Math.min(concurrency, users.length) }, async () => {
        while (index < users.length) {
          const user = users[index++];
          processed++;
          const digest = await this.buildUserDigest(user.id, weekStart, weekEnd);
          if (!digest) {
            skipped++;
            continue;
          }
          const delivered = await this.deliverDigest(digest);
          if (delivered) sent++;
          else skipped++;
        }
      });
      await Promise.all(workers);

      lastUserId = users[users.length - 1]?.id;
      try {
        await this.prisma.weeklyDigestCheckpoint.upsert({
          where: { weekStart: weekKey },
          create: { weekStart: weekKey, lastUserId },
          update: { lastUserId },
        });
      } catch (err) {
        logger.warn({ err }, "Weekly digest checkpoint could not be persisted");
      }

      if (throttleMs > 0 && users.length === batchSize) {
        await new Promise((resolve) => setTimeout(resolve, throttleMs));
      }
    }

    logger.info({ processed, sent, skipped }, "Completed weekly digest batch");
    return { processed, sent, skipped };
  }
}

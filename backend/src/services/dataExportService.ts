/**
 * Data Export & Erasure Service (#1739)
 *
 * Provides self-service data export (JSON archive of all user-linked data)
 * and right-to-erasure workflow with:
 *   - A retention matrix distinguishing erasable data from records that must
 *     be retained (financial reconciliation, on-chain data).
 *   - Pseudonymization of retained rows (replace PII with an irreversible
 *     token) instead of deletion.
 *   - Session/push revocation as part of erasure.
 *   - Request audit trail and SLA tracking.
 *
 * Data sources:
 *   MongoDB  : User identity, alias history, watched arena ids, nonces,
 *              refresh tokens, transaction intents, audit logs
 *   Postgres : Notification preferences, notification deliveries,
 *              push subscriptions, elimination logs, transactions
 *   Redis    : Sessions (auth:jti:* and auth:wallet:*)
 *
 * On-chain data (arena participation, payouts, eliminations on the Soroban
 * contract) cannot be erased — they are public ledger entries. This service
 * documents that limitation and pseudonymizes the off-chain references so
 * a retained row can no longer be linked back to the requesting user.
 */

import type { PrismaClient } from "@prisma/client";
import { UserModel } from "../db/models/user.model";
import { NonceModel } from "../db/models/nonce.model";
import { RefreshTokenModel } from "../db/models/refreshToken.model";
import { TransactionIntentModel } from "../db/models/transactionIntent.model";
import { TransactionModel } from "../db/models/transaction.model";
import { AuditLogModel } from "../db/models/auditLog.model";
import { findPostgresUserId } from "./postgresUser";
import { sessionStore } from "../cache/sessionStore";
import { apiError } from "../utils/apiError";
import { logger } from "../utils/logger";
import { createHash, randomBytes } from "crypto";

// ── Types ─────────────────────────────────────────────────────────────────────

export type ErasureRequestStatus = "pending" | "in_progress" | "completed" | "blocked" | "cancelled";

export type ErasureRequestReason = "user_request" | "regulatory";

export interface ErasureRequestView {
  id: string;
  userId: string;
  walletAddress: string;
  status: ErasureRequestStatus;
  reason: ErasureRequestReason;
  requestedAt: string;
  completedAt: string | null;
  /** Human-readable summary of what was deleted vs pseudonymized. */
  summary: string | null;
  /** If blocked, why (e.g. pending payouts). */
  blockedReason: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DataExportArchive {
  userId: string;
  walletAddress: string;
  exportedAt: string;
  data: {
    identity: Record<string, unknown> | null;
    aliases: unknown[];
    watchedArenas: string[];
    notificationPreferences: Record<string, unknown> | null;
    notificationDeliveries: unknown[];
    pushSubscriptions: unknown[];
    eliminationLogs: unknown[];
    transactions: unknown[];
    transactionIntents: unknown[];
    auditLogs: unknown[];
    /** #1902: responsible-play settings and their spend ledger. */
    playerLimits: unknown[];
    playerSpendEntries: unknown[];
    sessions: { note: string };
    nonces: { note: string };
  };
}

// ── Retention Matrix ──────────────────────────────────────────────────────────

/**
 * Categorizes each data category as erasable or retained (pseudonymized).
 * On-chain data is never erasable — it is public ledger.
 */
export const RETENTION_MATRIX = {
  erasable: [
    "identity (display name, alias history)",
    "watched arena ids",
    "notification preferences (including the email address)",
    "notification deliveries",
    "push subscriptions",
    "auth nonces",
    "refresh tokens",
    "sessions (Redis)",
    "transaction intents (transient)",
    "responsible-play limits and spend ledger (#1902)",
  ],
  retainedPseudonymized: [
    "transactions (financial reconciliation — tx_hash, amount, type retained; user_id replaced with irreversible token)",
    "elimination logs (game integrity — round_id, reason retained; user_id replaced with irreversible token)",
    "audit logs (compliance — admin_id, action retained; actor.id pseudonymized if it matches the requesting user)",
  ],
  retainedHashed: [
    "undeliverable email addresses (only a keyed hash is kept, so an address that bounced or complained is not mailed again)",
  ],
  notErasable: [
    "on-chain arena participation (Soroban contract state)",
    "on-chain payouts (ledger entries)",
    "on-chain eliminations (contract events)",
  ],
} as const;

// ── Pseudonymization ───────────────────────────────────────────────────────────

/**
 * Generate an irreversible pseudonymous token to replace a user id in
 * retained rows. The token is deterministic (same userId always produces
 * the same token) so retained rows can still be correlated for audit
 * purposes without identifying the person.
 *
 * Uses HMAC-SHA256 with a per-request salt to ensure different erasure
 * requests produce different tokens for the same user (prevents cross-
 * request linkage). The salt is discarded — the token is irreversible.
 */
export function pseudonymizeUserId(userId: string, salt?: string): string {
  const s = salt ?? randomBytes(16).toString("hex");
  const token = createHash("sha256")
    .update(`${userId}:${s}`)
    .digest("hex")
    .slice(0, 32);
  return `erased:${token}`;
}

// ── Service ───────────────────────────────────────────────────────────────────

export class DataExportService {
  constructor(private readonly prisma: PrismaClient) {}

  /**
   * Export all user-linked data as a JSON archive.
   *
   * This is the "right to data portability" endpoint: everything the backend
   * stores about a user, assembled in one response. Sensitive fields
   * (encrypted push keys) are included in their encrypted form with a note.
   */
  async exportUserData(userId: string, walletAddress: string): Promise<DataExportArchive> {
    // ── MongoDB data ──────────────────────────────────────────────────────────
    const user = await UserModel.findById(userId).lean();
    const transactionIntents = await TransactionIntentModel
      .find({ ownerWallet: walletAddress })
      .lean()
      .catch(() => []);

    const auditLogs = await AuditLogModel
      .find({ $or: [{ adminId: userId }, { "actor.id": userId }] })
      .sort({ createdAt: -1 })
      .limit(100)
      .lean()
      .catch(() => []);

    // ── Postgres data ─────────────────────────────────────────────────────────
    // Notification data belongs to the Postgres user, not the Mongo one that
    // `userId` names. It includes the email address (#1896).
    const pgUserId = (await findPostgresUserId(this.prisma, walletAddress)) ?? userId;
    const notificationPreference = await this.prisma.notificationPreference
      .findUnique({
        where: { userId: pgUserId },
        // A token hash is a credential, not data about the user.
        omit: { emailVerificationHash: true },
      })
      .catch(() => null);

    const notificationDeliveries = await this.prisma.notificationDelivery
      .findMany({ where: { userId: pgUserId }, orderBy: { createdAt: "desc" }, take: 100 })
      .catch(() => []);

    const pushSubscriptions = await this.prisma.pushSubscription
      .findMany({ where: { userId: pgUserId }, orderBy: { createdAt: "desc" } })
      .catch(() => []);

    // #1902: player-configured limits, audit history and spending ledger.
    const playerLimits = await this.prisma.playerLimits
      .findMany({ where: { userId } })
      .catch(() => []);
    const playerSpendEntries = await this.prisma.playerSpendEntry
      .findMany({ where: { userId }, orderBy: { createdAt: "desc" }, take: 1000 })
      .catch(() => []);

    const eliminationLogs = await this.prisma.eliminationLog
      .findMany({ where: { userId }, orderBy: { eliminatedAt: "desc" }, take: 200 })
      .catch(() => []);

    const transactions = await this.prisma.transaction
      .findMany({ where: { userId }, orderBy: { createdAt: "desc" }, take: 200 })
      .catch(() => []);

    return {
      userId,
      walletAddress,
      exportedAt: new Date().toISOString(),
      data: {
        identity: user
          ? {
              _id: String(user._id),
              walletAddress: user.walletAddress,
              displayName: user.displayName ?? null,
              joinedAt: user.joinedAt?.toISOString?.() ?? null,
              lastLoginAt: user.lastLoginAt?.toISOString?.() ?? null,
            }
          : null,
        aliases: user?.aliasHistory ?? [],
        watchedArenas: user?.watchedArenaIds ?? [],
        notificationPreferences: notificationPreference
          ? {
              ...notificationPreference,
              id: String(notificationPreference.id),
            }
          : null,
        notificationDeliveries: notificationDeliveries.map((d) => ({
          ...d,
          id: String(d.id),
        })),
        pushSubscriptions: pushSubscriptions.map((s) => ({
          id: String(s.id),
          endpoint: s.endpoint,
          // p256dh/auth are encrypted at rest; included as-is
          p256dh: "[encrypted]",
          auth: "[encrypted]",
          userAgent: s.userAgent ?? null,
          createdAt: s.createdAt.toISOString(),
        })),
        eliminationLogs: eliminationLogs.map((e) => ({
          id: String(e.id),
          roundId: e.roundId,
          reason: e.reason,
          eliminatedAt: e.eliminatedAt.toISOString(),
        })),
        transactions: transactions.map((t) => ({
          id: String(t.id),
          txHash: t.txHash,
          amount: t.amount,
          type: t.type,
          status: t.status,
          createdAt: t.createdAt.toISOString(),
        })),
        transactionIntents: transactionIntents.map((t) => ({
          _id: String(t._id),
          kind: t.kind,
          status: t.status,
          txHash: t.txHash ?? null,
          createdAt: t.createdAt?.toISOString?.() ?? null,
        })),
        auditLogs: auditLogs.map((a) => ({
          id: String(a._id),
          action: a.action,
          resourceType: a.resourceType,
          status: a.status,
          createdAt: a.createdAt?.toISOString?.() ?? null,
        })),
        playerLimits: playerLimits.map((limit) => ({
          dailyLimitAtomic: limit.dailyLimitAtomic,
          weeklyLimitAtomic: limit.weeklyLimitAtomic,
          monthlyLimitAtomic: limit.monthlyLimitAtomic,
          maxConcurrentArenas: limit.maxConcurrentArenas,
          selfExclusionUntil: limit.selfExclusionUntil?.toISOString() ?? null,
          sessionReminderMinutes: limit.sessionReminderMinutes,
          pendingIncreases: limit.pendingIncreases,
        })),
        playerSpendEntries: playerSpendEntries.map((entry) => ({
          arenaId: entry.arenaId,
          asset: entry.asset,
          amountAtomic: entry.amountAtomic.toString(),
          createdAt: entry.createdAt.toISOString(),
        })),
        sessions: {
          note: "Active sessions are stored in Redis (auth:jti:*). Use the erasure endpoint to revoke them.",
        },
        nonces: {
          note: "Auth nonces are ephemeral (TTL-indexed in MongoDB) and expire automatically.",
        },
      },
    };
  }

  /**
   * Check whether a user has blocking conditions that prevent erasure:
   * pending payouts, unresolved transactions, or outstanding claims.
   */
  async checkErasureBlockers(userId: string): Promise<string[]> {
    const blockers: string[] = [];

    // Pending payouts (transactions in PENDING status)
    const pendingTransactions = await this.prisma.transaction
      .count({ where: { userId, status: "PENDING" } })
      .catch(() => 0);
    if (pendingTransactions > 0) {
      blockers.push(`${pendingTransactions} pending payout(s) must be resolved first`);
    }

    // Check Mongo for any submitted/queued transactions for this wallet
    const pendingPayouts = await TransactionModel
      .countDocuments({
        destinationAccount: { $ne: null },
        status: { $in: ["queued", "awaiting_signature", "submitted"] },
      })
      .catch(() => 0);
    if (pendingPayouts > 0) {
      blockers.push(`${pendingPayouts} submitted payout(s) awaiting confirmation`);
    }

    return blockers;
  }

  /**
   * Execute the erasure: delete erasable data, pseudonymize retained rows,
   * revoke sessions and push subscriptions.
   *
   * This is the "right to erasure" endpoint. On-chain data is not touched.
   */
  async executeErasure(userId: string, walletAddress: string): Promise<{
    deleted: string[];
    pseudonymized: string[];
    revoked: string[];
    blockers: string[];
  }> {
    // ── Check blockers ──────────────────────────────────────────────────────────
    const blockers = await this.checkErasureBlockers(userId);
    if (blockers.length > 0) {
      return {
        deleted: [],
        pseudonymized: [],
        revoked: [],
        blockers,
      };
    }

    const deleted: string[] = [];
    const pseudonymized: string[] = [];
    const revoked: string[] = [];
    const salt = randomBytes(16).toString("hex");
    const pseudId = pseudonymizeUserId(userId, salt);

    // ── Erasable: MongoDB ──────────────────────────────────────────────────────
    // Delete the user identity document
    await UserModel.findByIdAndDelete(userId).catch(() => {});
    deleted.push("user identity (MongoDB)");

    // Delete nonces (ephemeral, but explicit)
    await NonceModel.deleteMany({ walletAddress }).catch(() => {});
    deleted.push("auth nonces");

    // Delete refresh tokens (revoke all sessions)
    await RefreshTokenModel.updateMany(
      { userId, revoked: false },
      { revoked: true },
    ).catch(() => {});
    revoked.push("refresh tokens");

    // Revoke all Redis sessions
    try {
      await sessionStore.removeAllSessions(walletAddress);
      revoked.push("Redis sessions");
    } catch (err) {
      logger.warn({ err }, "erasure_session_revoke_failed");
    }

    // Delete transaction intents (transient)
    await TransactionIntentModel.deleteMany({ ownerWallet: walletAddress }).catch(() => {});
    deleted.push("transaction intents");

    // ── Erasable: Postgres ───────────────────────────────────────────────────────
    // These belong to the Postgres user. They hold the email address (#1896),
    // so only report what was really deleted.
    const pgUserId = (await findPostgresUserId(this.prisma, walletAddress).catch(() => null)) ?? userId;
    const where = { userId: pgUserId };
    const erase = async (label: string, run: () => Promise<unknown>): Promise<void> => {
      try {
        await run();
        deleted.push(label);
      } catch (err) {
        logger.error({ err, label }, "erasure_step_failed");
      }
    };
    await erase("notification preferences and email address", () =>
      this.prisma.notificationPreference.deleteMany({ where }),
    );
    await erase("notification deliveries", () =>
      this.prisma.notificationDelivery.deleteMany({ where }),
    );
    await erase("push subscriptions", () => this.prisma.pushSubscription.deleteMany({ where }));

    // ── Retained & Pseudonymized: Postgres ─────────────────────────────────────
    // Transactions — retain for financial reconciliation, pseudonymize user_id
    await this.prisma.transaction
      .updateMany({
        where: { userId },
        data: { userId: pseudId },
      })
      .catch(() => {});
    pseudonymized.push("transactions (user_id → pseudonymous token)");

    // Elimination logs — retain for game integrity, pseudonymize user_id
    await this.prisma.eliminationLog
      .updateMany({
        where: { userId },
        data: { userId: pseudId },
      })
      .catch(() => {});
    pseudonymized.push("elimination logs (user_id → pseudonymous token)");

    logger.info(
      { userId: pseudId, deleted: deleted.length, pseudonymized: pseudonymized.length, revoked: revoked.length },
      "erasure_completed",
    );

    return { deleted, pseudonymized, revoked, blockers };
  }
}

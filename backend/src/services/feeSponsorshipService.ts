/**
 * Fee Sponsorship Service (#1413)
 *
 * Design note
 * -----------
 * Ownership   : Exclusively owns the lifecycle of a fee-sponsorship eligibility
 *               token for a winner's claim payout.
 *
 * State model : PENDING → CONSUMED (one-way, irreversible).
 *               EXPIRED is a virtual terminal state applied lazily when a
 *               token's TTL has elapsed without being consumed.
 *
 *   PENDING   — issued to a winner after their arena is SETTLED; the backend
 *               will cover the Stellar network fee for their claim.
 *   CONSUMED  — the token has been applied to exactly one payout submission.
 *               Re-use is rejected with 409 ELIGIBILITY_ALREADY_CONSUMED.
 *   EXPIRED   — the token was not consumed within TTL_HOURS.
 *
 * Storage     : Redis holds the tokens (`cache/feeEligibilityStore.ts`) and
 *               decides every transition in a Lua script, so exactly one
 *               consumer wins across all API replicas (#1883).  Expiry uses
 *               the Redis clock.  Postgres keeps one `FeeSponsorshipAudit` row
 *               per token.
 *
 * Failure     : Redis down     — issue and consume fail; nothing is sponsored.
 *               Redis failover — a replica promoted before it received a
 *               consume would offer the token again.  The audit row is a second
 *               compare-and-set that rejects that repeat, and it also stops a
 *               consumed transaction from being re-issued once Redis has
 *               dropped its keys.
 *               Postgres down  — issue fails, because prior consumption cannot
 *               be ruled out.  Consume relies on Redis alone and logs the
 *               missed audit write.
 *
 * Compatibility: Adds a new optional `sponsorFee` flag to POST /api/payouts.
 *               Existing payout creation calls that omit the flag are
 *               unaffected.  The config flag
 *               PAYOUTS_FEE_SPONSORSHIP_ENABLED (default false) gates the
 *               feature so it can be rolled out gradually.
 */

import { randomUUID } from "node:crypto";
import { Prisma, type FeeSponsorshipAudit, type PrismaClient } from "@prisma/client";
import {
  feeEligibilityStore,
  type EligibilityRecord,
  type FeeEligibilityStore,
} from "../cache/feeEligibilityStore";
import { prisma as defaultPrisma } from "../db/prisma";
import { logger } from "../utils/logger";
import { newId } from "../utils/id";
import {
  feeEligibilityIssuedTotal,
  feeEligibilityConsumedTotal,
  feeEligibilityExpiredTotal,
  feeEligibilityDoubleConsumeRejectedTotal,
} from "../utils/metrics";
import { env } from "../config/env";

// ── Config ────────────────────────────────────────────────────────────────────

export const FEE_SPONSORSHIP_ENABLED =
  env.PAYOUTS_FEE_SPONSORSHIP_ENABLED === "true";

/** Hours after which an unclaimed eligibility token expires. */
const TTL_HOURS = Number(env.PAYOUTS_FEE_SPONSORSHIP_TTL_HOURS ?? "72");

// ── Token types ───────────────────────────────────────────────────────────────

export type EligibilityStatus = "PENDING" | "CONSUMED" | "EXPIRED";
export type TransactionType = "payout" | "join" | "commit" | "reveal";

export interface FeeEligibilityToken {
  tokenId: string;
  payoutId?: string;
  arenaId?: string;
  winnerId: string;
  transactionType: TransactionType;
  issuedAt: string;  // ISO string
  expiresAt: string; // ISO string
  status: EligibilityStatus;
  consumedAt: string | null; // ISO string
}

// ── Errors ────────────────────────────────────────────────────────────────────

export class EligibilityConsumedError extends Error {
  readonly status = 409;
  readonly code = "ELIGIBILITY_ALREADY_CONSUMED";

  constructor(readonly tokenId: string) {
    super(`Fee eligibility token ${tokenId} has already been consumed for a prior claim.`);
    this.name = "EligibilityConsumedError";
  }
}

export class EligibilityExpiredError extends Error {
  readonly status = 409;
  readonly code = "ELIGIBILITY_EXPIRED";

  constructor(readonly tokenId: string) {
    super(`Fee eligibility token ${tokenId} has expired. A new token must be issued.`);
    this.name = "EligibilityExpiredError";
  }
}

export class EligibilityNotFoundError extends Error {
  readonly status = 404;
  readonly code = "ELIGIBILITY_NOT_FOUND";

  constructor(readonly tokenId: string) {
    super(`Fee eligibility token ${tokenId} not found.`);
    this.name = "EligibilityNotFoundError";
  }
}

// ── Mapping ───────────────────────────────────────────────────────────────────

function toToken(record: EligibilityRecord): FeeEligibilityToken {
  const elapsed = record.status === "PENDING" && record.expiresAtMs <= Date.now();
  const transactionType = record.transactionType as TransactionType;
  return {
    tokenId: record.tokenId,
    ...(record.transactionId &&
      (transactionType === "payout" ? { payoutId: record.transactionId } : { arenaId: record.transactionId })),
    winnerId: record.winnerId,
    transactionType,
    issuedAt: new Date(record.issuedAtMs).toISOString(),
    expiresAt: new Date(record.expiresAtMs).toISOString(),
    status: elapsed ? "EXPIRED" : record.status,
    consumedAt: record.consumedAtMs === null ? null : new Date(record.consumedAtMs).toISOString(),
  };
}

function fromAudit(row: FeeSponsorshipAudit): EligibilityRecord {
  return {
    tokenId: row.tokenId,
    winnerId: row.winnerId,
    transactionType: row.transactionType,
    transactionId: row.transactionId,
    status: row.status as EligibilityStatus,
    issuedAtMs: row.issuedAt.getTime(),
    expiresAtMs: row.expiresAt.getTime(),
    consumedAtMs: row.consumedAt?.getTime() ?? null,
  };
}

function toAudit(record: EligibilityRecord): Prisma.FeeSponsorshipAuditCreateInput {
  return {
    tokenId: record.tokenId,
    winnerId: record.winnerId,
    transactionType: record.transactionType,
    transactionId: record.transactionId,
    status: record.status,
    issuedAt: new Date(record.issuedAtMs),
    expiresAt: new Date(record.expiresAtMs),
    consumedAt: record.consumedAtMs === null ? null : new Date(record.consumedAtMs),
  };
}

// ── Service ───────────────────────────────────────────────────────────────────

export class FeeSponsorshipService {
  constructor(
    private readonly store: FeeEligibilityStore = feeEligibilityStore,
    private readonly prisma: Pick<PrismaClient, "feeSponsorshipAudit"> = defaultPrisma,
    private readonly ttlMs: number = TTL_HOURS * 60 * 60 * 1000,
  ) {}

  /**
   * Issue a new, one-time fee eligibility token for a transaction (#1518).
   * Supports payout claims and arena gameplay transactions (join, commit, reveal).
   *
   * Idempotent per (winnerId, transactionType, transactionId): while a token is
   * pending, and forever once it is consumed, issuing again returns that token.
   * An expired token is replaced.
   */
  async issueEligibility(
    winnerId: string,
    transactionType: TransactionType = "payout",
    transactionId: string | null = null,
  ): Promise<FeeEligibilityToken> {
    const spent = await this.prisma.feeSponsorshipAudit.findFirst({
      where: { winnerId, transactionType, transactionId, status: "CONSUMED" },
    });
    if (spent) return toToken(fromAudit(spent));

    const { record, created } = await this.store.issue({
      tokenId: newId("fse"),
      winnerId,
      transactionType,
      transactionId,
      ttlMs: this.ttlMs,
    });
    if (!created) {
      logger.debug({ winnerId, transactionType, transactionId }, "fee_eligibility_idempotent_return");
      return toToken(record);
    }

    feeEligibilityIssuedTotal.inc();
    logger.info({ tokenId: record.tokenId, transactionType, winnerId }, "fee_eligibility_issued");
    await this.audit(record.tokenId, async () => {
      await this.prisma.feeSponsorshipAudit.create({ data: toAudit(record) });
    });
    return toToken(record);
  }

  /**
   * Atomically consume a fee eligibility token.
   * Throws if the token is not found, already consumed, or expired.
   * After this call the backend will sponsor the network fee for the payout.
   */
  async consumeEligibility(tokenId: string): Promise<FeeEligibilityToken> {
    const result = await this.store.consume(tokenId, randomUUID());

    switch (result.outcome) {
      case "already_consumed":
        throw this.doubleConsume(tokenId);
      case "expired":
        if (result.first) {
          feeEligibilityExpiredTotal.inc();
          await this.audit(tokenId, async () => {
            await this.prisma.feeSponsorshipAudit.updateMany({
              where: { tokenId, status: "PENDING" },
              data: { status: "EXPIRED" },
            });
          });
        }
        throw new EligibilityExpiredError(tokenId);
      case "not_found":
        throw await this.explainMissing(tokenId);
    }

    const { record } = result;
    let recorded: boolean | undefined;
    await this.audit(tokenId, async () => {
      recorded = await this.recordConsumed(record);
    });
    // `undefined` means Postgres is unavailable: Redis already picked the winner.
    if (recorded === false) throw this.doubleConsume(tokenId);

    feeEligibilityConsumedTotal.inc();
    const token = toToken(record);
    logger.info({ tokenId, payoutId: token.payoutId, winnerId: token.winnerId }, "fee_eligibility_consumed");
    return token;
  }

  /**
   * Retrieve a token by id (read-only).
   */
  async getEligibility(tokenId: string): Promise<FeeEligibilityToken | null> {
    const record = await this.store.get(tokenId);
    return record && toToken(record);
  }

  /**
   * Returns all pending tokens for a given winner (for display in dashboard).
   */
  async listPendingForWinner(winnerId: string): Promise<FeeEligibilityToken[]> {
    return (await this.store.listPending(winnerId)).map(toToken);
  }

  /** Compare-and-set the audit row. False when it was already consumed. */
  private async recordConsumed(record: EligibilityRecord): Promise<boolean> {
    const { tokenId } = record;
    const { count } = await this.prisma.feeSponsorshipAudit.updateMany({
      where: { tokenId, status: { not: "CONSUMED" } },
      data: { status: "CONSUMED", consumedAt: new Date(record.consumedAtMs ?? Date.now()) },
    });
    if (count === 1) return true;
    try {
      // No row yet if the write at issue time was missed.
      await this.prisma.feeSponsorshipAudit.create({ data: toAudit(record) });
      return true;
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") return false;
      throw err;
    }
  }

  /** Redis no longer has the token; the audit row may still say what became of it. */
  private async explainMissing(tokenId: string): Promise<Error> {
    const row = await this.prisma.feeSponsorshipAudit.findUnique({ where: { tokenId } });
    if (row?.status === "CONSUMED") return this.doubleConsume(tokenId);
    if (row && (row.status === "EXPIRED" || row.expiresAt <= new Date())) return new EligibilityExpiredError(tokenId);
    return new EligibilityNotFoundError(tokenId);
  }

  private doubleConsume(tokenId: string): EligibilityConsumedError {
    feeEligibilityDoubleConsumeRejectedTotal.inc();
    logger.warn({ tokenId }, "fee_eligibility_double_consume_rejected");
    return new EligibilityConsumedError(tokenId);
  }

  /** Run an audit write without letting a Postgres outage undo a Redis decision. */
  private async audit(tokenId: string, write: () => Promise<void>): Promise<void> {
    try {
      await write();
    } catch (err) {
      logger.error({ err, tokenId }, "fee_eligibility_audit_write_failed");
    }
  }
}

// Singleton instance.
export const feeSponsorshipService = new FeeSponsorshipService();

/**
 * Data export and right-to-erasure (#1739, #1927).
 *
 * `userDataRegistry.ts` says which models hold personal data and what happens
 * to each; this service applies it. On-chain data is a public ledger and
 * cannot be erased.
 */

import { createHash, randomBytes } from "node:crypto";
import { JackpotAwardStatus, Prisma, type PrismaClient } from "@prisma/client";
import { model as mongoModel } from "mongoose";
import "../db/models/apiKey.model";
import "../db/models/auditLog.model";
import "../db/models/dataExportJob.model";
import "../db/models/erasureRequest.model";
import "../db/models/nonce.model";
import "../db/models/profileNameClaim.model";
import "../db/models/refreshToken.model";
import "../db/models/transactionIntent.model";
import "../db/models/user.model";
import { TransactionModel } from "../db/models/transaction.model";
import { sessionStore } from "../cache/sessionStore";
import { logger } from "../utils/logger";
import { findPostgresUserId } from "./postgresUser";
import {
  MONGO_USER_DATA,
  POSTGRES_USER_DATA,
  isUserData,
  type Classification,
  type UserDataSource,
  type UserIds,
} from "./userDataRegistry";

export const EXPORT_FORMAT_VERSION = 2;
const PAGE_SIZE = 500;
const ERASURE_TIMEOUT_MS = 120_000;
/** Payout states that can still move money. */
const UNFINISHED_PAYOUT = ["built", "queued", "awaiting_signature", "submitted"];

type Row = Record<string, unknown>;

export type ExportLine =
  | { type: "header"; version: number; userId: string; walletAddress: string; exportedAt: string }
  | { type: "record"; section: string; data: Row }
  | { type: "complete"; counts: Record<string, number> };

/** A source could not be read, so the export is not complete. */
export class DataExportError extends Error {
  constructor(
    readonly section: string,
    override readonly cause: unknown,
  ) {
    super(`Data export failed while reading ${section}`);
    this.name = "DataExportError";
  }
}

export interface ErasureResult {
  deleted: string[];
  pseudonymized: string[];
  revoked: string[];
  blockers: string[];
}

/** The slice of a Prisma delegate used here, for models chosen at run time. */
interface Delegate {
  findMany(args: unknown): Promise<Row[]>;
  updateMany(args: unknown): Promise<unknown>;
  deleteMany(args: unknown): Promise<unknown>;
}

const sources = (registry: Readonly<Record<string, Classification>>): [string, UserDataSource][] =>
  Object.entries(registry).filter((entry): entry is [string, UserDataSource] => isUserData(entry[1]));

const delegate = (client: object, name: string): Delegate =>
  (client as Record<string, Delegate>)[name.charAt(0).toLowerCase() + name.slice(1)]!;

const prismaModel = (name: string) =>
  Prisma.dmmf.datamodel.models.find((candidate) => candidate.name === name)!;

/** Columns with a foreign key to `users`. They follow that row when it is pseudonymized. */
export function userForeignKeys(name: string): string[] {
  return prismaModel(name).fields.flatMap((field) =>
    field.type === "User" ? [...(field.relationFromFields ?? [])] : [],
  );
}

function ownedBy(name: string, linkedBy: readonly string[], ids: UserIds) {
  const { fields } = prismaModel(name);
  return {
    OR: linkedBy.map((column) => ({
      [column]: fields.find((field) => field.name === column)?.isList
        ? { hasSome: [...ids] }
        : { in: [...ids] },
    })),
  };
}

function without(row: Row, omit: readonly string[] = []): Row {
  return Object.fromEntries(Object.entries(row).filter(([column]) => !omit.includes(column)));
}

/** A round holds every player's choice; only the user's own may leave. */
function ownChoices(row: Row, ids: UserIds): Row {
  const choices = Array.isArray(row.playerChoices) ? (row.playerChoices as Row[]) : [];
  return { ...row, playerChoices: choices.filter((choice) => ids.includes(String(choice?.userId))) };
}

/** An irreversible stand-in for a user. The salt is random and never stored. */
export function pseudonym(userId: string, salt = randomBytes(16).toString("hex")): string {
  return `erased:${createHash("sha256").update(`${userId}:${salt}`).digest("hex").slice(0, 32)}`;
}

/** One line of the archive. Prisma returns BigInt columns, which JSON cannot hold. */
export const toNdjson = (line: ExportLine | { type: "error"; message: string }): string =>
  `${JSON.stringify(line, (_key, value: unknown) =>
    typeof value === "bigint" ? value.toString() : value,
  )}\n`;

export class DataExportService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly pageSize = PAGE_SIZE,
  ) {}

  /**
   * Everything stored about a user, one line at a time. Throws
   * `DataExportError` if a source cannot be read; only a full export ends with
   * a `complete` line.
   */
  async *exportUserData(userId: string, walletAddress: string): AsyncGenerator<ExportLine> {
    yield {
      type: "header",
      version: EXPORT_FORMAT_VERSION,
      userId,
      walletAddress,
      exportedAt: new Date().toISOString(),
    };

    const ids = await this.idsOf(userId, walletAddress).catch((cause: unknown) => {
      throw new DataExportError("postgres.User", cause);
    });
    const sections: [string, AsyncIterable<Row>][] = [
      ...sources(MONGO_USER_DATA).map(([name, source]): [string, AsyncIterable<Row>] => [
        `mongo.${name}`,
        this.mongoRows(name, source, ids),
      ]),
      ...sources(POSTGRES_USER_DATA).map(([name, source]): [string, AsyncIterable<Row>] => [
        `postgres.${name}`,
        this.postgresRows(name, source, ids),
      ]),
      ["archive.transactions", this.archivedRows("transactions", ids)],
      ["archive.elimination_logs", this.archivedRows("elimination_logs", ids)],
    ];

    const counts: Record<string, number> = {};
    for (const [section, rows] of sections) {
      counts[section] = 0;
      const iterator = rows[Symbol.asyncIterator]();
      try {
        for (;;) {
          const next = await iterator.next().catch((cause: unknown) => {
            throw new DataExportError(section, cause);
          });
          if (next.done) break;
          counts[section] += 1;
          yield { type: "record", section, data: next.value };
        }
      } finally {
        await iterator.return?.();
      }
    }
    yield { type: "complete", counts };
  }

  /** Reasons the user cannot be erased yet: money still owed to them or moving. */
  async checkErasureBlockers(userId: string, walletAddress: string): Promise<string[]> {
    const ids = await this.idsOf(userId, walletAddress);
    const owner = { in: [...ids] };
    const [pending, awards, rewards, payouts] = await Promise.all([
      this.prisma.transaction.count({ where: { userId: owner, status: "PENDING" } }),
      this.prisma.jackpotAward.count({ where: { winnerId: owner, status: { not: JackpotAwardStatus.paid } } }),
      this.prisma.referralReward.count({
        where: {
          referralCode: { referrerId: owner },
          state: { in: ["qualified", "submitted", "failed"] },
        },
      }),
      TransactionModel.countDocuments({
        destinationAccount: walletAddress,
        status: { $in: UNFINISHED_PAYOUT },
      }),
    ]);
    const reasons: [number, string][] = [
      [pending, "pending payout(s) must be resolved first"],
      [awards, "unpaid jackpot award(s) must be resolved first"],
      [rewards, "unpaid referral reward(s) must be resolved first"],
      [payouts, "submitted payout(s) awaiting confirmation"],
    ];
    return reasons.filter(([count]) => count > 0).map(([count, reason]) => `${count} ${reason}`);
  }

  /**
   * Apply the registry. Throws if any step fails. Every step can be repeated,
   * and sessions end last, so the user can retry.
   */
  async executeErasure(userId: string, walletAddress: string): Promise<ErasureResult> {
    const blockers = await this.checkErasureBlockers(userId, walletAddress);
    const result: ErasureResult = { deleted: [], pseudonymized: [], revoked: [], blockers };
    if (blockers.length > 0) return result;

    const ids = await this.idsOf(userId, walletAddress);
    const token = pseudonym(userId);
    const report = (store: string, name: string, source: UserDataSource) => {
      if (source.erase === "delete") result.deleted.push(`${store} ${name}`);
      if (source.erase === "pseudonymize") result.pseudonymized.push(`${store} ${name}`);
    };

    await this.prisma.$transaction(
      async (tx) => {
        await this.releaseClans(tx, ids);
        await this.closeReferrals(tx, ids);
        await this.forgetArenaCreator(tx, ids, token);
        for (const [name, source] of sources(POSTGRES_USER_DATA)) {
          if (name !== "User") await this.erasePostgres(tx, name, source, ids, token);
        }
        await tx.user.updateMany({ where: { walletAddress }, data: { walletAddress: token } });
      },
      { timeout: ERASURE_TIMEOUT_MS, maxWait: 10_000 },
    );
    for (const [name, source] of sources(POSTGRES_USER_DATA)) report("postgres", name, source);

    for (const [name, source] of sources(MONGO_USER_DATA)) {
      await this.eraseMongo(name, source, ids, token);
      report("mongo", name, source);
    }

    await sessionStore.removeAllSessions(walletAddress);
    result.revoked.push("sessions");

    logger.info(
      { userId: token, deleted: result.deleted.length, pseudonymized: result.pseudonymized.length },
      "erasure_completed",
    );
    return result;
  }

  private async idsOf(userId: string, walletAddress: string): Promise<UserIds> {
    const postgresId = await findPostgresUserId(this.prisma, walletAddress);
    return [...new Set([userId, walletAddress, ...(postgresId ? [postgresId] : [])])];
  }

  // ── Reading ────────────────────────────────────────────────────────────────

  private async *postgresRows(name: string, source: UserDataSource, ids: UserIds): AsyncGenerator<Row> {
    const key = name === "FeeSponsorshipAudit" ? "tokenId" : "id";
    const owned = ownedBy(name, source.linkedBy, ids);
    let after: unknown;
    for (;;) {
      const page = await delegate(this.prisma, name).findMany({
        where: after === undefined ? owned : { AND: [owned, { [key]: { gt: after } }] },
        orderBy: { [key]: "asc" },
        take: this.pageSize,
      });
      for (const row of page) {
        yield without(name === "Round" ? ownChoices(row, ids) : row, source.omit);
      }
      if (page.length < this.pageSize) return;
      after = page[page.length - 1]![key];
    }
  }

  private async *mongoRows(name: string, source: UserDataSource, ids: UserIds): AsyncGenerator<Row> {
    const cursor = mongoModel(name)
      .find(this.mongoFilter(source, ids))
      .select((source.omit ?? []).map((column) => `-${column}`).join(" "))
      .lean()
      .cursor({ batchSize: this.pageSize });
    for await (const row of cursor) yield row as Row;
  }

  /**
   * Rows in partitions the retention worker moved to cold storage. The columns
   * are those of the live table, which the Prisma client cannot query there.
   */
  private async *archivedRows(
    table: "transactions" | "elimination_logs",
    ids: UserIds,
  ): AsyncGenerator<Row> {
    const partitions = await this.prisma.$queryRaw<{ name: string }[]>`
      SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'archive' AND c.relkind = 'r' AND c.relname LIKE ${`${table}_p%`}
      ORDER BY c.relname`;
    for (const { name } of partitions) {
      if (!/^[a-z_]+_p\d{4}_\d{2}$/.test(name)) continue;
      // The name comes from the system catalog and matches the pattern above.
      const relation = Prisma.raw(`"archive"."${name}"`);
      let after = "";
      for (;;) {
        const page = await this.prisma.$queryRaw<Row[]>`
          SELECT * FROM ${relation}
          WHERE user_id IN (${Prisma.join([...ids])}) AND id > ${after}
          ORDER BY id LIMIT ${this.pageSize}`;
        yield* page;
        if (page.length < this.pageSize) break;
        after = String(page[page.length - 1]!.id);
      }
    }
  }

  // ── Erasing ────────────────────────────────────────────────────────────────

  private async erasePostgres(
    tx: Prisma.TransactionClient,
    name: string,
    source: UserDataSource,
    ids: UserIds,
    token: string,
  ): Promise<void> {
    if (source.erase === "retain") return;
    const table = delegate(tx, name);
    if (source.erase === "delete") {
      await table.deleteMany({ where: ownedBy(name, source.linkedBy, ids) });
      return;
    }
    if (source.scrub) {
      await table.updateMany({ where: ownedBy(name, source.linkedBy, ids), data: source.scrub });
    }
    const keys = userForeignKeys(name);
    for (const column of source.linkedBy.filter((candidate) => !keys.includes(candidate))) {
      await table.updateMany({ where: ownedBy(name, [column], ids), data: { [column]: token } });
    }
  }

  private async eraseMongo(
    name: string,
    source: UserDataSource,
    ids: UserIds,
    token: string,
  ): Promise<void> {
    if (source.erase === "retain") return;
    const collection = mongoModel(name);
    if (source.erase === "delete") {
      await collection.deleteMany(this.mongoFilter(source, ids));
      return;
    }
    if (source.scrub) {
      await collection.updateMany(this.mongoFilter(source, ids), { $set: source.scrub });
    }
    for (const column of source.linkedBy) {
      await collection.updateMany({ [column]: { $in: [...ids] } }, { $set: { [column]: token } });
    }
  }

  private mongoFilter(source: UserDataSource, ids: UserIds): Record<string, unknown> {
    return {
      $or: source.linkedBy.map((column) => ({
        // Only a Mongo id can be cast to an ObjectId.
        [column]: { $in: column === "_id" ? ids.filter((id) => /^[0-9a-f]{24}$/.test(id)) : [...ids] },
      })),
    };
  }

  /** Hand an owned clan to its longest-standing other member, or delete it. */
  private async releaseClans(tx: Prisma.TransactionClient, ids: UserIds): Promise<void> {
    const memberships = await tx.clanMember.findMany({ where: { userId: { in: [...ids] } } });
    for (const { clanId, role } of memberships) {
      const heir =
        role === "owner"
          ? await tx.clanMember.findFirst({
              where: { clanId, userId: { notIn: [...ids] } },
              orderBy: [{ joinedAt: "asc" }, { id: "asc" }],
              include: { user: { select: { walletAddress: true } } },
            })
          : null;
      if (role === "owner" && !heir) {
        await tx.clan.delete({ where: { id: clanId } });
        continue;
      }
      if (heir) await tx.clanMember.update({ where: { id: heir.id }, data: { role: "owner" } });
      await tx.clan.update({
        where: { id: clanId },
        data: {
          memberCount: { decrement: 1 },
          ...(heir && { ownerAddress: heir.user.walletAddress }),
        },
      });
    }
  }

  /** Stop the user's codes, and revoke rewards that have not been earned yet. */
  private async closeReferrals(tx: Prisma.TransactionClient, ids: UserIds): Promise<void> {
    const owner = { in: [...ids] };
    await tx.referralCode.updateMany({
      where: { referrerId: owner },
      data: { attributionWindowExpiresAt: new Date() },
    });
    await tx.referralReward.updateMany({
      where: { state: "pending", OR: [{ refereeId: owner }, { referralCode: { referrerId: owner } }] },
      data: { state: "revoked", revokeReason: "account_erased" },
    });
  }

  /** The creator's wallet is also kept inside the arena's metadata. */
  private async forgetArenaCreator(
    tx: Prisma.TransactionClient,
    ids: UserIds,
    token: string,
  ): Promise<void> {
    await tx.$executeRaw`
      UPDATE arenas SET metadata = jsonb_set(metadata::jsonb, '{createdBy}', to_jsonb(${token}::text))
      WHERE created_by IN (${Prisma.join([...ids])}) AND metadata->>'createdBy' IS NOT NULL`;
  }
}

import { randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import mongoose from "mongoose";
import { prisma } from "../../src/db/prisma";
import { AuditLogModel } from "../../src/db/models/auditLog.model";
import { DataExportJobModel } from "../../src/db/models/dataExportJob.model";
import { ErasureRequestModel } from "../../src/db/models/erasureRequest.model";
import { TransactionModel } from "../../src/db/models/transaction.model";
import { UserModel } from "../../src/db/models/user.model";
import { createDataExportRouter } from "../../src/routes/dataExport";
import { DataExportService, type ExportLine } from "../../src/services/dataExportService";

/** Export and erasure against real databases (#1927). */
describe("data export and erasure (#1927)", () => {
  const service = new DataExportService(prisma, 100);
  let mongoId: string;
  let userId: string;
  let wallet: string;
  let other: { id: string; walletAddress: string };
  let server: http.Server | undefined;

  const exportAll = async () => {
    const sections = new Map<string, Record<string, unknown>[]>();
    let last: ExportLine | undefined;
    for await (const line of service.exportUserData(mongoId, wallet)) {
      if (line.type === "record") {
        sections.set(line.section, [...(sections.get(line.section) ?? []), line.data]);
      }
      last = line;
    }
    return { sections, last };
  };

  const get = async (target: DataExportService) => {
    const app = express();
    app.use(express.json());
    app.use(
      "/api/users",
      createDataExportRouter(target, (req, _res, next) => {
        (req as unknown as { user: unknown }).user = { id: mongoId, walletAddress: wallet };
        next();
      }),
    );
    app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      res.status(500).json({ error: err.message });
    });
    server = app.listen(0);
    const { port } = server.address() as AddressInfo;
    return (path: string, method = "GET", body?: unknown) =>
      new Promise<{ status: number; text: string; complete: boolean }>((resolve, reject) => {
        const req = http.request(
          { port, path: `/api/users/me/${path}`, method, headers: { "content-type": "application/json" } },
          (res) => {
            let text = "";
            res.setEncoding("utf8");
            res.on("data", (chunk: string) => (text += chunk));
            res.on("error", () => undefined);
            res.on("close", () => resolve({ status: res.statusCode!, text, complete: res.complete }));
          },
        );
        req.on("error", reject);
        req.end(body ? JSON.stringify(body) : undefined);
      });
  };

  beforeEach(async () => {
    wallet = `G${randomUUID()}`;
    mongoId = String((await UserModel.create({
          walletAddress: wallet,
          displayName: "Ada",
          joinedAt: new Date(),
          lastLoginAt: new Date(),
        }))._id);
    userId = (await prisma.user.create({ data: { walletAddress: wallet } })).id;
    other = await prisma.user.create({ data: { walletAddress: `G${randomUUID()}` } });
  });

  afterEach(() => {
    server?.close();
    server = undefined;
  });

  /** One row in each table the issue names, plus the retained ledgers. */
  async function populate() {
    const arena = await prisma.arena.create({
      data: { createdBy: wallet, metadata: { createdBy: wallet, title: "Final" } },
    });
    const round = await prisma.round.create({
      data: {
        arenaId: arena.id,
        roundNumber: 1,
        allActivePlayerIds: [userId, other.id],
        playerChoices: [
          { userId, choice: "heads" },
          { userId: other.id, choice: "tails" },
        ],
      },
    });
    const clan = await prisma.clan.create({
      data: {
        name: randomUUID(),
        tag: randomUUID().slice(0, 5),
        ownerAddress: wallet,
        memberCount: 2,
        members: { create: [{ userId, role: "owner" }, { userId: other.id }] },
      },
    });
    const jackpot = await prisma.jackpot.create({ data: { stakeToken: randomUUID() } });
    const award = await prisma.jackpotAward.create({
      data: {
        jackpotId: jackpot.id,
        arenaId: arena.id,
        winnerId: mongoId,
        destinationAccount: wallet,
        amountAtomic: 5n,
        awardReason: "streak",
        status: "paid",
        idempotencyKey: `jackpot-award:${jackpot.id}:${arena.id}:${mongoId}`,
      },
    });
    await prisma.arenaMessage.create({ data: { arenaId: arena.id, userId, content: "hello" } });
    const report = await prisma.messageReport.create({
      data: { messageId: randomUUID(), reporterId: userId, reason: "spam" },
    });
    await prisma.follow.createMany({
      data: [
        { followerId: userId, followingId: other.id },
        { followerId: other.id, followingId: userId },
      ],
    });
    const code = await prisma.referralCode.create({
      data: {
        referrerId: userId,
        code: randomUUID(),
        attributionWindowExpiresAt: new Date(Date.now() + 86_400_000),
      },
    });
    const reward = await prisma.referralReward.create({
      data: { referralCodeId: code.id, refereeId: other.id, state: "paid" },
    });
    const theirCode = await prisma.referralCode.create({
      data: { referrerId: other.id, code: randomUUID(), attributionWindowExpiresAt: new Date() },
    });
    await prisma.referralReward.create({ data: { referralCodeId: theirCode.id, refereeId: userId } });
    const transaction = await prisma.transaction.create({
      data: { userId, txHash: randomUUID(), amount: 1, type: "DEPOSIT", status: "SUCCESS" },
    });
    await prisma.eliminationLog.create({ data: { userId, roundId: round.id } });
    return { arena, clan, award, report, code, reward, theirCode, transaction };
  }

  it("exports every section, and only the user's own data", async () => {
    await populate();
    const { sections, last } = await exportAll();

    for (const [section, count] of Object.entries({
      "mongo.User": 1,
      "postgres.ArenaMessage": 1,
      "postgres.MessageReport": 1,
      "postgres.Follow": 2,
      "postgres.ClanMember": 1,
      "postgres.ReferralCode": 1,
      "postgres.ReferralReward": 1,
      "postgres.JackpotAward": 1,
      "postgres.Transaction": 1,
      "postgres.EliminationLog": 1,
    })) {
      expect([section, sections.get(section)?.length]).toEqual([section, count]);
    }
    expect(sections.get("postgres.Round")).toEqual([
      expect.objectContaining({ playerChoices: [{ userId, choice: "heads" }] }),
    ]);
    expect(JSON.stringify([...sections.values()], (_k, v) => (typeof v === "bigint" ? String(v) : v)))
      .not.toContain(other.walletAddress);
    expect(last).toMatchObject({ type: "complete", counts: { "postgres.Follow": 2 } });
  });

  it("exports rows from partitions moved to cold storage", async () => {
    const name = "transactions_p1999_01";
    await prisma.$executeRawUnsafe(`CREATE TABLE archive.${name} (LIKE public.transactions INCLUDING ALL)`);
    try {
      await prisma.$executeRawUnsafe(
        `INSERT INTO archive.${name} (id, tx_hash, user_id, amount, type, status, created_at)
         SELECT 'old-' || g, 'hash-' || g, $1, 1, 'DEPOSIT', 'SUCCESS', '1999-01-05' FROM generate_series(1, 250) g`,
        userId,
      );
      const { sections } = await exportAll();
      expect(sections.get("archive.transactions")).toHaveLength(250);
    } finally {
      await prisma.$executeRawUnsafe(`DROP TABLE archive.${name}`);
    }
  });

  it("streams more than 100,000 rows without dropping or repeating any", async () => {
    const total = 100_050;
    await prisma.$executeRaw`
      INSERT INTO notification_deliveries (id, user_id, type, channel, status, dedupe_key)
      SELECT gen_random_uuid()::text, ${userId}, 'round', 'in_app', 'sent', g::text
      FROM generate_series(1, ${total}) g`;
    const seen = new Set<unknown>();
    let complete = false;
    for await (const line of new DataExportService(prisma).exportUserData(mongoId, wallet)) {
      if (line.type === "record" && line.section === "postgres.NotificationDelivery") seen.add(line.data.id);
      if (line.type === "complete") {
        complete = true;
        expect(line.counts["postgres.NotificationDelivery"]).toBe(total);
      }
    }
    expect(complete).toBe(true);
    expect(seen.size).toBe(total);
  }, 120_000);

  it("serves NDJSON and records the completed export", async () => {
    await populate();
    const request = await get(service);
    const { status, text, complete } = await request("data-export");
    expect([status, complete]).toEqual([200, true]);
    const lines = text.trim().split("\n").map((line) => JSON.parse(line));
    expect(lines[0].type).toBe("header");
    expect(lines.at(-1).type).toBe("complete");
    expect(lines.find((line) => line.section === "postgres.JackpotAward").data.amountAtomic).toBe("5");
    const { exports } = JSON.parse((await request("data-export/status")).text);
    expect(exports).toEqual([expect.objectContaining({ status: "completed" })]);
  });

  it("breaks the download and records the failure when a source fails", async () => {
    const broken = new Proxy(prisma, {
      get: (target, key) =>
        key === "follow"
          ? { findMany: () => Promise.reject(new Error("connection lost")) }
          : Reflect.get(target, key),
    });
    const request = await get(new DataExportService(broken));
    const { text, complete } = await request("data-export");
    expect(complete).toBe(false);
    expect(text).not.toContain('"type":"complete"');
    expect(text).not.toContain("connection lost");
    expect(await DataExportJobModel.findOne({ userId: mongoId }).lean()).toMatchObject({
      status: "failed",
      failedSection: "postgres.Follow",
    });
  });

  it("deletes or pseudonymizes every table and leaves other users alone", async () => {
    const rows = await populate();
    await AuditLogModel.create({
      adminId: "admin",
      actor: { type: "user", id: mongoId },
      action: "LIMIT",
      resourceType: "user",
      resourceId: mongoId,
      status: "success",
      ipAddress: "10.0.0.1",
    });

    const result = await service.executeErasure(mongoId, wallet);
    expect(result.blockers).toEqual([]);

    const owner = { in: [mongoId, userId, wallet] };
    expect(await prisma.arenaMessage.count({ where: { userId: owner } })).toBe(0);
    expect(await prisma.follow.count({ where: { OR: [{ followerId: owner }, { followingId: owner }] } })).toBe(0);
    expect(await prisma.clanMember.count({ where: { userId: owner } })).toBe(0);
    expect(await UserModel.findById(mongoId)).toBeNull();

    // The retained rows survive, but their user no longer has a wallet.
    const { user } = await prisma.transaction.findFirstOrThrow({
      where: { id: rows.transaction.id },
      include: { user: true },
    });
    expect(user.walletAddress).toMatch(/^erased:[0-9a-f]{32}$/);
    expect(await prisma.user.findUnique({ where: { walletAddress: wallet } })).toBeNull();
    expect(await prisma.messageReport.count({ where: { id: rows.report.id } })).toBe(1);
    expect(await prisma.referralReward.count({ where: { id: rows.reward.id } })).toBe(1);
    expect(await prisma.jackpotAward.findUniqueOrThrow({ where: { id: rows.award.id } })).toMatchObject({
      winnerId: user.walletAddress,
      destinationAccount: user.walletAddress,
      idempotencyKey: null,
    });
    expect(await prisma.arena.findUniqueOrThrow({ where: { id: rows.arena.id } })).toMatchObject({
      createdBy: user.walletAddress,
      metadata: { createdBy: user.walletAddress, title: "Final" },
    });
    // The clan goes to its other member, and the unearned referral is closed.
    expect(await prisma.clan.findUniqueOrThrow({ where: { id: rows.clan.id } })).toMatchObject({
      ownerAddress: other.walletAddress,
      memberCount: 1,
    });
    expect(
      await prisma.referralReward.findFirstOrThrow({ where: { referralCodeId: rows.theirCode.id } }),
    ).toMatchObject({ state: "revoked" });
    expect(await AuditLogModel.countDocuments({ ipAddress: "10.0.0.1" })).toBe(0);

    const after = await exportAll();
    expect([...after.sections.keys()]).toEqual([]);
    // Repeating it is harmless.
    await expect(service.executeErasure(mongoId, wallet)).resolves.toMatchObject({ blockers: [] });
  });

  it("is blocked by the user's unpaid money, not by anyone else's", async () => {
    const payout = (destinationAccount: string) => ({
      _id: randomUUID(),
      payoutId: randomUUID(),
      idempotencyKey: randomUUID(),
      sourceAccount: randomUUID(),
      destinationAccount,
      asset: "USDC",
      amountStroops: "1",
      nonce: 1,
      status: "submitted",
      unsignedXdr: "xdr",
    });
    await TransactionModel.create(payout(other.walletAddress));
    expect(await service.checkErasureBlockers(mongoId, wallet)).toEqual([]);

    await TransactionModel.create(payout(wallet));
    await prisma.transaction.create({
      data: { userId, txHash: randomUUID(), amount: 1, type: "WITHDRAW", status: "PENDING" },
    });
    const request = await get(service);
    const response = await request("erasure", "POST", { confirm: true });
    expect(response.status).toBe(409);
    expect(JSON.parse(response.text).request.blockedReason).toMatch(/1 pending payout.*1 submitted payout/);
    expect(await UserModel.findById(mongoId)).not.toBeNull();
  });

  it("rolls back Postgres and records the failure when a step fails", async () => {
    await populate();
    const follow = new Proxy({}, { get: () => () => Promise.reject(new Error("lock timeout")) });
    const broken = new Proxy(prisma, {
      get: (target, key) =>
        key === "$transaction"
          ? (run: (tx: unknown) => unknown, options: object) =>
              target.$transaction(
                (tx) =>
                  run(
                    new Proxy(tx, {
                      get: (client, name) => (name === "follow" ? follow : Reflect.get(client, name)),
                    }),
                  ) as Promise<unknown>,
                options,
              )
          : Reflect.get(target, key),
    });
    const request = await get(new DataExportService(broken));
    expect((await request("erasure", "POST", { confirm: true })).status).toBe(500);
    expect(await ErasureRequestModel.findOne({ userId: mongoId }).lean()).toMatchObject({ status: "failed" });
    expect(await prisma.arenaMessage.count({ where: { userId } })).toBe(1);
    expect(mongoose.connection.readyState).toBe(1);
  });
});

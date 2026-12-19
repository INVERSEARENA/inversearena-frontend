/**
 * Clan membership keyed by canonical user id (#1977).
 */

type Row = Record<string, any>;

const db = {
  users: [] as Row[],
  clans: [] as Row[],
  members: [] as Row[],
  seq: 0,
};

function uniqueViolation(target: string) {
  return Object.assign(new Error("Unique constraint failed"), {
    code: "P2002",
    meta: { target: [target] },
  });
}

function applyCount(row: Row, data: Row) {
  for (const [key, value] of Object.entries(data)) {
    if (value && typeof value === "object" && "increment" in value) row[key] += value.increment;
    else if (value && typeof value === "object" && "decrement" in value) row[key] -= value.decrement;
    else row[key] = value;
  }
  return row;
}

const fakePrisma: any = {
  user: {
    upsert: async ({ where }: Row) => {
      let user = db.users.find((u) => u.walletAddress === where.walletAddress);
      if (!user) {
        // Yield so concurrent callers interleave like real queries.
        await Promise.resolve();
        user = db.users.find((u) => u.walletAddress === where.walletAddress);
        if (!user) {
          user = { id: `user-${++db.seq}`, walletAddress: where.walletAddress };
          db.users.push(user);
        }
      }
      return { id: user.id };
    },
    findUnique: async ({ where }: Row) => {
      const user = db.users.find((u) => u.walletAddress === where.walletAddress);
      return user ? { id: user.id } : null;
    },
  },
  clan: {
    create: async ({ data }: Row) => {
      if (db.clans.some((c) => c.name === data.name || c.tag === data.tag)) throw uniqueViolation("tag");
      const clan = { id: `clan-${++db.seq}`, ...data };
      db.clans.push(clan);
      return clan;
    },
    findUnique: async ({ where }: Row) => db.clans.find((c) => c.id === where.id) ?? null,
    update: async ({ where, data }: Row) => applyCount(db.clans.find((c) => c.id === where.id)!, data),
  },
  clanMember: {
    create: async ({ data }: Row) => {
      await Promise.resolve();
      if (db.members.some((m) => m.userId === data.userId)) throw uniqueViolation("user_id");
      const member = { id: `member-${++db.seq}`, joinedAt: new Date(), ...data };
      db.members.push(member);
      return member;
    },
    findUnique: async ({ where, include }: Row) => {
      const member = db.members.find((m) => m.userId === where.userId);
      if (!member) return null;
      return include?.user
        ? { ...member, user: { walletAddress: db.users.find((u) => u.id === member.userId)!.walletAddress } }
        : { ...member };
    },
    update: async ({ where, data }: Row) => ({ ...applyCount(db.members.find((m) => m.id === where.id)!, data) }),
    delete: async ({ where }: Row) => {
      const index = db.members.findIndex((m) => m.id === where.id);
      return db.members.splice(index, 1)[0];
    },
  },
  $transaction: async (arg: any) => (typeof arg === "function" ? arg(fakePrisma) : Promise.all(arg)),
};

jest.mock("../../src/db/prisma", () => ({ prisma: fakePrisma }));

import { ClanError, clanService } from "../../src/services/clanService";

const OWNER = "GOWNER";
const ALICE = "GALICE";
const BOB = "GBOB";

function userIdOf(wallet: string): string {
  return db.users.find((u) => u.walletAddress === wallet)!.id;
}

async function expectClanError(promise: Promise<unknown>, status: number, code: string) {
  const error = await promise.then(
    () => null,
    (e) => e,
  );
  expect(error).toBeInstanceOf(ClanError);
  expect(error).toMatchObject({ status, code });
}

beforeEach(() => {
  db.users = [];
  db.clans = [];
  db.members = [];
  db.seq = 0;
});

describe("ClanService (#1977)", () => {
  it("stores the owner's canonical user id, not the wallet address", async () => {
    const clan = await clanService.createClan("Alpha", "ALPH", OWNER);

    expect(clan.ownerAddress).toBe(OWNER);
    expect(db.members).toEqual([
      expect.objectContaining({ clanId: clan.id, userId: userIdOf(OWNER), role: "owner" }),
    ]);
    expect(db.members[0]!.userId).not.toBe(OWNER);
  });

  it("lets only one of two concurrent joins by the same user succeed", async () => {
    const a = await clanService.createClan("Alpha", "ALPH", OWNER);
    const b = await clanService.createClan("Bravo", "BRAV", BOB);

    const results = await Promise.allSettled([
      clanService.joinClan(a.id, ALICE),
      clanService.joinClan(b.id, ALICE),
    ]);

    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(rejected.reason).toBeInstanceOf(ClanError);
    expect(rejected.reason).toMatchObject({ status: 409, code: "ALREADY_IN_CLAN" });
    expect(db.members.filter((m) => m.userId === userIdOf(ALICE))).toHaveLength(1);
    expect(a.memberCount + b.memberCount).toBe(3);
  });

  it("rejects creating a second clan while already a member", async () => {
    await clanService.createClan("Alpha", "ALPH", OWNER);
    await expectClanError(clanService.createClan("Bravo", "BRAV", OWNER), 409, "ALREADY_IN_CLAN");
  });

  it("maps a taken name or tag to a 409", async () => {
    await clanService.createClan("Alpha", "ALPH", OWNER);
    await expectClanError(clanService.createClan("Alpha", "ALPH", BOB), 409, "CLAN_TAKEN");
  });

  it("blocks the owner from leaving until ownership is transferred", async () => {
    const clan = await clanService.createClan("Alpha", "ALPH", OWNER);
    await clanService.joinClan(clan.id, ALICE);

    await expectClanError(clanService.leaveClan(clan.id, OWNER), 409, "OWNER_MUST_TRANSFER");

    await clanService.updateMemberRole(clan.id, userIdOf(ALICE), "owner", OWNER);
    expect(db.clans[0]!.ownerAddress).toBe(ALICE);
    expect(db.members.find((m) => m.userId === userIdOf(ALICE))!.role).toBe("owner");
    expect(db.members.find((m) => m.userId === userIdOf(OWNER))!.role).toBe("officer");

    await clanService.leaveClan(clan.id, OWNER);
    expect(db.members.map((m) => m.userId)).toEqual([userIdOf(ALICE)]);
    expect(db.clans[0]!.memberCount).toBe(1);
  });

  it("only lets the current owner transfer ownership", async () => {
    const clan = await clanService.createClan("Alpha", "ALPH", OWNER);
    await clanService.joinClan(clan.id, ALICE);
    await clanService.joinClan(clan.id, BOB);

    await expectClanError(
      clanService.updateMemberRole(clan.id, userIdOf(BOB), "owner", ALICE),
      403,
      "OWNER_ONLY",
    );
    expect(db.clans[0]!.ownerAddress).toBe(OWNER);
  });

  it("enforces kick authorization", async () => {
    const clan = await clanService.createClan("Alpha", "ALPH", OWNER);
    await clanService.joinClan(clan.id, ALICE);
    await clanService.joinClan(clan.id, BOB);

    await expectClanError(
      clanService.kickMember(clan.id, userIdOf(BOB), ALICE),
      403,
      "INSUFFICIENT_PERMISSIONS",
    );
    await expectClanError(
      clanService.kickMember(clan.id, userIdOf(OWNER), OWNER),
      403,
      "CANNOT_KICK_OWNER",
    );

    await clanService.updateMemberRole(clan.id, userIdOf(ALICE), "officer", OWNER);
    await clanService.kickMember(clan.id, userIdOf(BOB), ALICE);
    expect(db.members.some((m) => m.userId === userIdOf(BOB))).toBe(false);
    expect(db.clans[0]!.memberCount).toBe(2);
  });

  it("does not let an officer of another clan kick", async () => {
    const a = await clanService.createClan("Alpha", "ALPH", OWNER);
    await clanService.createClan("Bravo", "BRAV", BOB);
    await clanService.joinClan(a.id, ALICE);

    await expectClanError(
      clanService.kickMember(a.id, userIdOf(ALICE), BOB),
      403,
      "INSUFFICIENT_PERMISSIONS",
    );
  });
});

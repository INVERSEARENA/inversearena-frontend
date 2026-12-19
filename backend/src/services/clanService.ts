import type { Clan, ClanMember, Prisma } from "@prisma/client";
import { prisma } from "../db/prisma";
import { ensurePostgresUserId, findPostgresUserId } from "./postgresUser";

const MAX_CLAN_SIZE = 100;
const MIN_TAG_LENGTH = 2;
const MAX_TAG_LENGTH = 5;

export type ClanRole = "owner" | "officer" | "member";

/** A clan rule violation the route maps straight to an HTTP status. */
export class ClanError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ClanError";
  }
}

function uniqueViolationTarget(error: unknown): string | null {
  if (
    typeof error !== "object" ||
    error === null ||
    (error as { code?: unknown }).code !== "P2002"
  ) {
    return null;
  }
  const target = (error as { meta?: { target?: unknown } }).meta?.target;
  return Array.isArray(target) ? target.join(",") : String(target ?? "");
}

/** Maps a unique-constraint error from a clan write to a typed 409. */
function toConflict(error: unknown): unknown {
  const target = uniqueViolationTarget(error);
  if (target === null) return error;
  if (/user_?id/i.test(target)) {
    return new ClanError(409, "ALREADY_IN_CLAN", "User is already in a clan");
  }
  return new ClanError(409, "CLAN_TAKEN", "A clan with this name or tag already exists");
}

export class ClanService {
  validateTag(tag: string): boolean {
    return tag.length >= MIN_TAG_LENGTH && tag.length <= MAX_TAG_LENGTH && /^[A-Z0-9]+$/.test(tag);
  }

  /** Canonical `users.id` for a wallet; clan membership is keyed by it. */
  resolveUserId(walletAddress: string): Promise<string> {
    return ensurePostgresUserId(prisma, walletAddress);
  }

  async createClan(
    name: string,
    tag: string,
    ownerAddress: string,
    description?: string,
  ): Promise<Clan> {
    if (!this.validateTag(tag)) {
      throw new ClanError(
        400,
        "INVALID_TAG",
        `Invalid tag. Must be ${MIN_TAG_LENGTH}-${MAX_TAG_LENGTH} characters, uppercase letters and numbers only`,
      );
    }

    const ownerUserId = await this.resolveUserId(ownerAddress);
    try {
      return await prisma.$transaction(async (tx) => {
        const clan = await tx.clan.create({
          data: {
            name,
            tag: tag.toUpperCase(),
            ownerAddress,
            description,
            joinPolicy: "open",
            memberCount: 1,
          },
        });
        await tx.clanMember.create({
          data: { clanId: clan.id, userId: ownerUserId, role: "owner" },
        });
        return clan;
      });
    } catch (error) {
      throw toConflict(error);
    }
  }

  async getClanById(clanId: string): Promise<Clan | null> {
    return prisma.clan.findUnique({
      where: { id: clanId },
      include: { members: true },
    });
  }

  async getClanByTag(tag: string): Promise<Clan | null> {
    return prisma.clan.findUnique({
      where: { tag: tag.toUpperCase() },
      include: { members: true },
    });
  }

  /**
   * One clan per user is enforced by the unique index on
   * `clan_members.user_id`, so two concurrent joins cannot both succeed:
   * the loser gets a typed 409 instead of a second membership.
   */
  async joinClan(clanId: string, walletAddress: string, role: ClanRole = "member"): Promise<ClanMember> {
    const userId = await this.resolveUserId(walletAddress);
    try {
      return await prisma.$transaction(async (tx) => {
        const clan = await tx.clan.findUnique({ where: { id: clanId } });
        if (!clan) throw new ClanError(404, "CLAN_NOT_FOUND", "Clan not found");
        if (clan.memberCount >= MAX_CLAN_SIZE) {
          throw new ClanError(409, "CLAN_FULL", `Clan is full (max ${MAX_CLAN_SIZE} members)`);
        }

        const member = await tx.clanMember.create({ data: { clanId, userId, role } });
        await tx.clan.update({
          where: { id: clanId },
          data: { memberCount: { increment: 1 } },
        });
        return member;
      });
    } catch (error) {
      throw toConflict(error);
    }
  }

  private async membershipOf(
    clanId: string,
    walletAddress: string,
  ): Promise<ClanMember | null> {
    const userId = await findPostgresUserId(prisma, walletAddress);
    if (!userId) return null;
    const member = await prisma.clanMember.findUnique({ where: { userId } });
    return member && member.clanId === clanId ? member : null;
  }

  async leaveClan(clanId: string, walletAddress: string): Promise<void> {
    const member = await this.membershipOf(clanId, walletAddress);
    if (!member) {
      throw new ClanError(404, "NOT_A_MEMBER", "User is not a member of this clan");
    }
    if (member.role === "owner") {
      throw new ClanError(409, "OWNER_MUST_TRANSFER", "Owner cannot leave clan. Transfer ownership first");
    }

    await prisma.$transaction([
      prisma.clanMember.delete({ where: { id: member.id } }),
      prisma.clan.update({ where: { id: clanId }, data: { memberCount: { decrement: 1 } } }),
    ]);
  }

  /** `userId` is the canonical user id of the member being removed. */
  async kickMember(clanId: string, userId: string, adminAddress: string): Promise<void> {
    const admin = await this.membershipOf(clanId, adminAddress);
    if (!admin || !["owner", "officer"].includes(admin.role)) {
      throw new ClanError(403, "INSUFFICIENT_PERMISSIONS", "Insufficient permissions");
    }

    const member = await prisma.clanMember.findUnique({ where: { userId } });
    if (!member || member.clanId !== clanId) {
      throw new ClanError(404, "NOT_A_MEMBER", "User is not a member of this clan");
    }
    if (member.role === "owner") {
      throw new ClanError(403, "CANNOT_KICK_OWNER", "Cannot kick clan owner");
    }

    await prisma.$transaction([
      prisma.clanMember.delete({ where: { id: member.id } }),
      prisma.clan.update({ where: { id: clanId }, data: { memberCount: { decrement: 1 } } }),
    ]);
  }

  /**
   * Changes a member's role. Making someone owner is a transfer: the current
   * owner becomes an officer and `Clan.ownerAddress` follows the new owner,
   * so the owner role and the clan row never disagree.
   */
  async updateMemberRole(
    clanId: string,
    userId: string,
    newRole: ClanRole,
    adminAddress: string,
  ): Promise<ClanMember> {
    const admin = await this.membershipOf(clanId, adminAddress);
    if (!admin || admin.role !== "owner") {
      throw new ClanError(403, "OWNER_ONLY", "Only owner can change roles");
    }
    if (newRole === "owner") {
      return this.transferOwnership(clanId, userId, admin);
    }
    if (userId === admin.userId) {
      throw new ClanError(409, "OWNER_MUST_TRANSFER", "Transfer ownership before changing your own role");
    }

    const member = await prisma.clanMember.findUnique({ where: { userId } });
    if (!member || member.clanId !== clanId) {
      throw new ClanError(404, "NOT_A_MEMBER", "User is not a member of this clan");
    }
    return prisma.clanMember.update({ where: { id: member.id }, data: { role: newRole } });
  }

  private async transferOwnership(
    clanId: string,
    newOwnerUserId: string,
    currentOwner: ClanMember,
  ): Promise<ClanMember> {
    if (newOwnerUserId === currentOwner.userId) {
      return currentOwner;
    }
    return prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const target = await tx.clanMember.findUnique({
        where: { userId: newOwnerUserId },
        include: { user: { select: { walletAddress: true } } },
      });
      if (!target || target.clanId !== clanId) {
        throw new ClanError(404, "NOT_A_MEMBER", "User is not a member of this clan");
      }

      await tx.clanMember.update({ where: { id: currentOwner.id }, data: { role: "officer" } });
      await tx.clan.update({
        where: { id: clanId },
        data: { ownerAddress: target.user.walletAddress },
      });
      return tx.clanMember.update({ where: { id: target.id }, data: { role: "owner" } });
    });
  }

  async getClanLeaderboard(limit: number = 100): Promise<Clan[]> {
    return prisma.clan.findMany({
      orderBy: [{ totalWins: "desc" }, { createdAt: "desc" }],
      take: limit,
    });
  }

  async getClanMembers(clanId: string): Promise<ClanMember[]> {
    return prisma.clanMember.findMany({
      where: { clanId },
      orderBy: { role: "asc" },
    });
  }

  async updateClanStats(
    clanId: string,
    wins?: number,
    staked?: number,
  ): Promise<Clan> {
    const data: Record<string, any> = {};
    if (wins !== undefined) data.totalWins = { increment: wins };
    if (staked !== undefined) data.totalStaked = { increment: staked };

    return prisma.clan.update({
      where: { id: clanId },
      data,
    });
  }
}

export const clanService = new ClanService();

import type { PrismaClient } from "@prisma/client";
import { prisma as defaultPrisma } from "../db/prisma";

/**
 * The Postgres `users.id` of a wallet. Access tokens carry the Mongo user id,
 * which the foreign keys on `users` do not accept; the wallet address is what
 * the two stores share.
 */
export async function ensurePostgresUserId(
  prisma: Pick<PrismaClient, "user">,
  walletAddress: string,
): Promise<string> {
  const user = await prisma.user.upsert({
    where: { walletAddress },
    create: { walletAddress },
    update: {},
    select: { id: true },
  });
  return user.id;
}

export async function findPostgresUserId(
  prisma: Pick<PrismaClient, "user">,
  walletAddress: string,
): Promise<string | null> {
  const user = await prisma.user.findUnique({ where: { walletAddress }, select: { id: true } });
  return user?.id ?? null;
}

/** `ensurePostgresUserId` against the shared client, for callers outside the service layer. */
export const resolvePostgresUserId = (walletAddress: string): Promise<string> =>
  ensurePostgresUserId(defaultPrisma, walletAddress);

import type { PrismaClient } from "@prisma/client";
import { prisma as defaultPrisma } from "../db/prisma";
import { getConfiguredNetwork } from "../config/network";

/** Network-scoped arena lookups shared by the route-facing services (#1976). */
export class ArenaRepository {
  constructor(private readonly prisma: PrismaClient = defaultPrisma) {}

  /** O(1) primary-key lookup. */
  async exists(arenaId: string): Promise<boolean> {
    const arena = await this.prisma.arena.findFirst({
      where: { id: arenaId, network: getConfiguredNetwork() },
      select: { id: true },
    });
    return arena !== null;
  }

  /** The creator wallet, or null when the arena does not exist. */
  async findCreator(arenaId: string): Promise<string | null> {
    const arena = await this.prisma.arena.findFirst({
      where: { id: arenaId, network: getConfiguredNetwork() },
      select: { createdBy: true },
    });
    return arena?.createdBy ?? null;
  }
}

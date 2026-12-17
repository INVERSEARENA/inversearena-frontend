/**
 * Arena Query Service (#1749).
 *
 * Extracts arena discovery, filtering, search, and keyset pagination out of routes/arenas.ts.
 */

import type { PrismaClient } from "@prisma/client";
import type { Prisma } from "@prisma/client";
import { decodeCursorInput, encodeKeysetCursor } from "../utils/keysetPagination";
import { apiError } from "../utils/apiError";
import { getConfiguredNetwork } from "../config/network";

export interface ListArenasOptions {
  limit?: number;
  cursor?: string;
  filter?: "all" | "active" | "pending" | "closed";
  search?: string;
}

export class ArenaQueryService {
  private metadataOf(value: Prisma.JsonValue): Record<string, unknown> {
    return value && typeof value === "object" && !Array.isArray(value)
      ? value as Prisma.JsonObject
      : {};
  }
  constructor(private readonly prisma: PrismaClient) {}

  async listArenas(options: ListArenasOptions = {}) {
    const limit = options.limit ?? 25;
    const filter = options.filter ?? "all";
    const search = options.search ?? "";

    const decoded = decodeCursorInput(options.cursor);

    const where: Prisma.ArenaWhereInput = { network: getConfiguredNetwork() };

    if (filter !== "all") {
      where.status = filter === "active" ? "ACTIVE" : filter === "pending" ? "PENDING" : "CLOSED";
    }

    let skip: number | undefined = undefined;

    if (decoded.mode === "keyset") {
      const lastCreatedAt = new Date(String(decoded.cursor.sortValues.createdAt));
      const lastId = decoded.cursor.id;
      where.OR = [
        { createdAt: { lt: lastCreatedAt } },
        { createdAt: lastCreatedAt, id: { lt: lastId } },
      ];
    } else if (decoded.mode === "legacy") {
      skip = decoded.offset;
    }

    const rows = await this.prisma.arena.findMany({
      where,
      include: {
        pools: true,
        rounds: {
          orderBy: { roundNumber: "desc" },
          take: 1,
        },
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: limit + 1,
      ...(skip !== undefined ? { skip } : {}),
    });

    let pageRows = rows;
    if (search) {
      const searchLower = search.toLowerCase();
      pageRows = pageRows.filter((arena) => {
        const metadata = this.metadataOf(arena.metadata);
        return (
          arena.id.toLowerCase().includes(searchLower) ||
          (typeof metadata.number === "string" && metadata.number.toLowerCase().includes(searchLower)) ||
          (typeof metadata.name === "string" && metadata.name.toLowerCase().includes(searchLower))
        );
      });
    }

    const hasMore = pageRows.length > limit;
    const items = pageRows.slice(0, limit);

    let nextCursor: string | null = null;
    if (hasMore && items.length > 0) {
      const last = items[items.length - 1];
      nextCursor = encodeKeysetCursor(
        { createdAt: last.createdAt.toISOString() },
        last.id,
      );
    }

    return {
      items: items.map((arena) => {
        const metadata = this.metadataOf(arena.metadata);
        return {
          id: arena.id,
          network: arena.network,
          number: typeof metadata.number === "string" ? metadata.number : `#${arena.id.substring(0, 4)}`,
          name: typeof metadata.name === "string" ? metadata.name : "Unnamed Arena",
          playersJoined: arena.pools.length,
          maxPlayers: typeof metadata.maxPlayers === "number" ? metadata.maxPlayers : 100,
          roundSpeed: typeof metadata.roundSpeed === "string" ? metadata.roundSpeed : "1 MIN",
          stake: typeof metadata.entryFee === "number" ? `${metadata.entryFee} USDC` : "Unknown",
          poolYield: "+8.0% APY",
          status: typeof metadata.status === "string" ? metadata.status : "ACTIVE",
          badge: typeof metadata.badge === "string" ? metadata.badge : undefined,
          isFeatured: typeof metadata.isFeatured === "boolean" ? metadata.isFeatured : false,
          createdAt: arena.createdAt.toISOString(),
        };
      }),
      cursor: nextCursor,
      hasMore,
    };
  }

  async getArenaById(id: string) {
    const arena = await this.prisma.arena.findFirst({
      where: { id, network: getConfiguredNetwork() },
      include: {
        rounds: {
          orderBy: { roundNumber: "desc" },
        },
        pools: true,
      },
    });

    if (!arena) {
      throw apiError(404, "ARENA_NOT_FOUND", `Arena with ID ${id} not found`);
    }

    return arena;
  }
}

import type { PrismaClient } from "@prisma/client";
import { prisma as defaultPrisma } from "../db/prisma";
import { ArenaStats } from "../types/arena";
import { getChainReaders } from "./chain";
import {
  mapGameStateToStatus,
  type ArenaReader,
  type OnChainArenaSnapshot,
} from "./chain/arenaReader";
import { getCurrentLedgerSequence } from "./ledgerClock";
import { getRollbackGuard } from "./ledgerContinuity";
import { getSorobanBreaker } from "../utils/circuitBreaker";
import { cache, cacheKeys, cacheTTL } from "../cache/cacheService";
import { logger } from "../utils/logger";
import { getConfiguredNetwork } from "../config/network";
import { getAssetMetadata } from "../types/asset";
import { arenaStatsFallbackTotal } from "../metrics/domains/ops.metrics";

interface VerifiedOnChainSnapshot extends OnChainArenaSnapshot {
  ledgerSequence: number;
  verifiedAt: string;
}

export class ArenaStatsService {
  constructor(
    private prisma: PrismaClient = defaultPrisma,
    private readonly arenaReader: Pick<ArenaReader, "getSnapshotOrThrow"> = getChainReaders().arena,
  ) {}

  async getArenaStats(arenaId: string): Promise<ArenaStats> {
    const arena = await this.prisma.arena.findFirst({ where: { id: arenaId, network: getConfiguredNetwork() },
      include: {
        // Round-level fields (state/metadata) are needed across the *whole*
        // history — yield fallback and SETTLED detection both scan every
        // round, not just the latest — so we still fetch all rounds. But
        // eliminationLogs was pulling every elimination row's full content
        // into memory (id, reason, eliminatedAt, ...) just to read distinct
        // userIds; that's fetched separately below via a single distinct
        // query instead, which Prisma can satisfy without materializing
        // full row objects for a long-running arena's entire history.
        rounds: {
          orderBy: { roundNumber: "asc" },
        },
      },
    });

    if (!arena) {
      throw new Error(`Arena with ID ${arenaId} not found`);
    }

    const statsReader = (this.prisma as unknown as {
      arenaStats?: {
        findUnique?: (args: { where: { arenaId: string } }) => Promise<{
          players: number;
          eliminations: number;
          yieldAccrued: number;
          currentPotAtomic?: bigint;
        } | null>;
      };
    }).arenaStats;
    const precomputed = statsReader?.findUnique ? await statsReader.findUnique({ where: { arenaId } }) : null;

    const metadata = (arena.metadata as Record<string, unknown>) ?? {};
    const entryFee =
      (metadata.entryFee as number | undefined) ??
      (metadata.minStake as number | undefined) ??
      0;
    const maxPlayers = (metadata.maxPlayers as number | undefined) ?? 0;
    const joinDeadline =
      typeof metadata.joinDeadline === "string" ? metadata.joinDeadline : null;
    const arenaName =
      (metadata.name as string | undefined) ?? `Arena ${arenaId.slice(0, 8)}`;
    const stakeToken =
      (metadata.stakeToken as string | undefined) ?? "XLM";

    const rounds = arena.rounds;
    const lastRound = rounds[rounds.length - 1];
    const currentRound = lastRound !== undefined ? lastRound.roundNumber : 0;

    // ── #1408: One combined, all-or-nothing on-chain read ─────────────────
    // Previously player count / yield / status each had their own try/catch
    // that silently fell back to a DB-derived value with no signal to the
    // caller — a partial RPC hiccup could mix live and stale fields with
    // nothing to tell them apart. Now: either all three come from a single
    // live read (degraded=false), or — if that fails — all three come from
    // the last verified snapshot (degraded=true, with the ledger it was
    // verified at), or — if there has never been a successful read for this
    // arena — all three fall back to the pre-#1408 DB-derived values,
    // unflagged, exactly as before.
    const contractAddress = metadata.contractAddress as string | undefined;
    const vaultContractAddress =
      (metadata.vaultContractAddress as string | undefined) ?? contractAddress;

    let onChainOverlay: VerifiedOnChainSnapshot | null = null;
    let degraded = false;

    // While ledger rollback recovery is active (#1490) no on-chain read is
    // trustworthy and none may be cached, so the live attempt is skipped and
    // the response is flagged degraded without exposing RPC internals.
    if (contractAddress && vaultContractAddress && !getRollbackGuard().isQuarantined()) {
      try {
        onChainOverlay = await this.fetchAndCacheOnChainSnapshot(
          arenaId,
          contractAddress,
          vaultContractAddress,
        );
      } catch (err) {
        const cached = await cache.get<VerifiedOnChainSnapshot>(
          cacheKeys.arenaOnChainSnapshot(arenaId),
        );
        if (cached) {
          logger.warn(
            {
              subsystem: "arena-stats",
              arenaId,
              err: err instanceof Error ? err.message : String(err),
              snapshotLedgerSequence: cached.ledgerSequence,
            },
            "Live on-chain read failed; serving last verified snapshot",
          );
          onChainOverlay = cached;
          degraded = true;
        }
        // No snapshot has ever been verified for this arena — fall through
        // to the DB-derived values below, matching pre-#1408 behavior.
      }
    }

    // A rollback may have been exposed while the live read was in flight.
    if (getRollbackGuard().isQuarantined()) {
      onChainOverlay = null;
      degraded = true;
    }

    const dbPlayerCount = precomputed?.players ?? await this.prisma.pool.count({ where: { arenaId } });
    const playerCount = onChainOverlay ? onChainOverlay.playerCount : dbPlayerCount;

    const snapshotMissing = !precomputed;
    if (snapshotMissing) {
      // #1979: fallback is rare and metered. Normal reads use the precomputed
      // snapshot maintained on write.
      arenaStatsFallbackTotal.inc({ reason: "missing_snapshot" });
    }

    const eliminatedCount = precomputed
      ? precomputed.eliminations
      : await this.countDistinctEliminations(arenaId);
    const survivorCount = Math.max(0, playerCount - eliminatedCount);

    const latestRound = rounds[rounds.length - 1];
    // #1979: sum typed base-unit stakes in SQL; never read JSON metadata.
    const potAtomic = precomputed
      ? (precomputed.currentPotAtomic ?? 0n)
      : await this.sumLatestRoundStakeAtomic(latestRound?.id);
    const stakeDecimals = getAssetMetadata(stakeToken).decimals;
    const currentPot = Number(potAtomic) / 10 ** stakeDecimals;

    let yieldAccrued: number;
    if (onChainOverlay) {
      yieldAccrued = onChainOverlay.yieldAccrued;
    } else {
      yieldAccrued = precomputed?.yieldAccrued ?? 0;
      if (precomputed) {
        // Incremental stats are authoritative for DB-backed reads.
        yieldAccrued = precomputed.yieldAccrued;
      } else {
        yieldAccrued = 0;
      rounds.forEach((round) => {
        if (round.state === "RESOLVED") {
          const roundMetadata = (round.metadata as Record<string, unknown>) ?? {};
          const roundYield = (roundMetadata.oracleYield as number | undefined) ?? 0;
          yieldAccrued += roundYield;
        }
      });
      }
    }

    // Check if prize has been claimed by looking for a SETTLED round — this
    // is DB state either way, live read or degraded snapshot.
    const prizeClaimed = rounds.some((r) => r.state === "SETTLED");
    const status = onChainOverlay
      ? mapGameStateToStatus(onChainOverlay.gameState, prizeClaimed)
      : this.deriveStatusFromRounds(rounds);

    if (snapshotMissing) {
      // Self-heal: write the precomputed snapshot so the next read is cheap.
      const statsModel = (this.prisma as unknown as {
        arenaStats?: { upsert?: (args: unknown) => Promise<unknown> };
      }).arenaStats;
      if (statsModel?.upsert) {
        await statsModel.upsert({
          where: { arenaId },
          create: {
            arenaId,
            players: dbPlayerCount,
            rounds: rounds.length,
            eliminations: eliminatedCount,
            yieldAccrued,
            currentPotAtomic: potAtomic,
          },
          update: {
            players: dbPlayerCount,
            rounds: rounds.length,
            eliminations: eliminatedCount,
            yieldAccrued,
            currentPotAtomic: potAtomic,
            version: { increment: 1 },
          },
        });
      }
    }

    return {
      arenaId,
      network: getConfiguredNetwork(),
      arenaName,
      currentPot,
      playerCount,
      maxPlayers,
      survivorCount,
      currentRound,
      entryFee,
      stakeToken,
      joinDeadline,
      yieldAccrued,
      status,
      lastUpdated: new Date().toISOString(),
      degraded,
      ledgerSequence: onChainOverlay?.ledgerSequence ?? null,
      snapshotVerifiedAt: onChainOverlay?.verifiedAt ?? null,
      optionCount: onChainOverlay?.optionCount === 3 ? 3 : 2,
    };
  }

  /**
   * #1979: count distinct eliminated users in one SQL aggregate. No row set is
   * materialized in Node. The legacy fallback only exists for unit-test doubles
   * that do not expose $queryRaw.
   */
  private async countDistinctEliminations(arenaId: string): Promise<number> {
    if (typeof this.prisma.$queryRaw === "function") {
      const rows = await this.prisma.$queryRaw<Array<{ count: bigint | number }>>`
        SELECT COUNT(DISTINCT e.user_id)::bigint AS count
        FROM elimination_logs e
        INNER JOIN rounds r ON r.id = e.round_id
        WHERE r.arena_id = ${arenaId}
      `;
      const raw = rows[0]?.count ?? 0;
      return typeof raw === "bigint" ? Number(raw) : Number(raw);
    }
    const fallback = this.prisma.eliminationLog as unknown as {
      findMany?: (args: unknown) => Promise<Array<{ userId: string }>>;
    };
    if (fallback.findMany) {
      const rows = await fallback.findMany({
        where: { round: { arenaId } },
        distinct: ["userId"],
        select: { userId: true },
      });
      return rows.length;
    }
    return 0;
  }

  /** Sum the latest round's stake column as a bigint in one SQL aggregate. */
  private async sumLatestRoundStakeAtomic(roundId: string | undefined): Promise<bigint> {
    if (!roundId) return 0n;
    const roundChoice = (this.prisma as unknown as {
      roundChoice?: {
        aggregate?: (args: unknown) => Promise<{ _sum?: { stakeAtomic?: bigint | number | null } }>;
      };
    }).roundChoice;
    if (!roundChoice?.aggregate) return 0n;
    const result = await roundChoice.aggregate({
      _sum: { stakeAtomic: true },
      where: { roundId },
    });
    const total = result?._sum?.stakeAtomic ?? 0n;
    return typeof total === "bigint" ? total : BigInt(total);
  }

  /**
   * Attempt a live on-chain read; on success, persist it as the new "last
   * verified" snapshot so a future failed read has something to degrade to.
   */
  private async fetchAndCacheOnChainSnapshot(
    arenaId: string,
    contractAddress: string,
    vaultContractAddress: string,
  ): Promise<VerifiedOnChainSnapshot> {
    const [snapshot, ledgerSequence] = await Promise.all([
      getSorobanBreaker().fire(() =>
        this.arenaReader.getSnapshotOrThrow(contractAddress, vaultContractAddress),
      ),
      getCurrentLedgerSequence(), // already circuit-breaker-wrapped internally
    ]);

    const verified: VerifiedOnChainSnapshot = {
      ...snapshot,
      ledgerSequence,
      verifiedAt: new Date().toISOString(),
    };

    // Never persist a read taken while a rollback is being recovered from.
    if (!getRollbackGuard().isQuarantined()) {
      await cache.set(
        cacheKeys.arenaOnChainSnapshot(arenaId),
        verified,
        cacheTTL.ARENA_ONCHAIN_SNAPSHOT,
      );
    }

    return verified;
  }

  /**
   * Fallback status derivation from round states when on-chain read is unavailable.
   */
  private deriveStatusFromRounds(
    rounds: Array<{ state: string }>,
  ): string {
    if (rounds.length === 0) return "pending";

    const latestRound = rounds[rounds.length - 1]!;
    const roundState = latestRound.state;

    // If any round is SETTLED, the arena is settled
    if (rounds.some((r) => r.state === "SETTLED")) return "settled";

    // Otherwise map round state to arena status
    switch (roundState) {
      case "OPEN":
        return "active";
      case "CLOSED":
        return "active";
      case "RESOLVED":
        return "resolved";
      case "SETTLED":
        return "settled";
      default:
        return roundState.toLowerCase();
    }
  }
}

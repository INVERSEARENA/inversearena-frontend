/** Cancellation recovery is derived from typed round data and live contract state. */
import { PrismaClient, type Arena, type Round } from "@prisma/client";
import { getChainReaders } from "./chain";
import type { ArenaReader } from "./chain/arenaReader";
import { isVerifiedRead } from "../types/onChainRead";
import type { PlayerChoice } from "../types/round";
import { getConfiguredNetwork } from "../config/network";

export type RecoveryStatus = "refundable" | "submitted" | "confirmed" | "failed";

export interface ParticipantRecovery {
  userId: string;
  walletAddress: string;
  arenaId: string;
  arenaName: string;
  totalStaked: number;
  recoveryStatus: RecoveryStatus;
  refundAmount: number;
  failureReason?: string;
}

export interface ArenaCancellationRecovery {
  arenaId: string;
  arenaName: string;
  cancelledAt: string;
  participants: ParticipantRecovery[];
  totalRefundable: number;
  totalRefunded: number;
  verified?: boolean;
}

export interface BatchRecoveryOptions {
  concurrency?: number;
  budgetMs?: number;
}

type ParticipantStake = { userId: string; totalStaked: number };

/** Typed Round.playerChoices is the persisted participant/stake source. */
function collectParticipants(rounds: Round[]): Map<string, ParticipantStake> {
  const participants = new Map<string, ParticipantStake>();
  for (const round of rounds) {
    const choices = Array.isArray(round.playerChoices)
      ? (round.playerChoices as unknown as PlayerChoice[])
      : [];
    for (const choice of choices) {
      if (!choice || typeof choice.userId !== "string" || typeof choice.stake !== "number") continue;
      const current = participants.get(choice.userId);
      if (current) current.totalStaked += choice.stake;
      else participants.set(choice.userId, { userId: choice.userId, totalStaked: choice.stake });
    }
  }
  return participants;
}

const ONCHAIN_CONCURRENCY = 5;
const ONCHAIN_BUDGET_MS = 2000;

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  async function run(): Promise<void> {
    while (next < items.length) {
      const index = next++;
      results[index] = await worker(items[index]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => run()));
  return results;
}

export class CancellationRecoveryService {
  private cache = new Map<string, ParticipantRecovery[]>();

  constructor(
    private prisma: PrismaClient,
    private readonly arenaReader: Pick<ArenaReader, "readGameState" | "readPlayerStatus"> =
      getChainReaders().arena,
  ) {}

  invalidateUser(userId: string): void {
    for (const key of this.cache.keys()) {
      if (key.startsWith(`${userId}:`)) this.cache.delete(key);
    }
  }

  async getArenaRecovery(arenaId: string): Promise<ArenaCancellationRecovery | null> {
    const arena = await this.prisma.arena.findFirst({ where: { id: arenaId, network: getConfiguredNetwork() },
      include: { rounds: { orderBy: { roundNumber: "asc" } } },
    });
    if (!arena) return null;

    const chainState = await this.arenaReader.readGameState(arena.id);
    if (!isVerifiedRead(chainState) || chainState.value !== "Cancelled") return null;

    const participants = collectParticipants(arena.rounds);
    const users = participants.size
      ? await this.prisma.user.findMany({ where: { id: { in: [...participants.keys()] } } })
      : [];
    const walletById = new Map(users.map((user) => [user.id, user.walletAddress]));
    const records = await Promise.all([...participants.values()].map((participant) =>
      this.toRecovery(arena, participant, walletById.get(participant.userId) ?? ""),
    ));
    return this.buildArenaRecovery(arena, records);
  }

  /**
   * Batched recovery lookup for up to N candidate arenas (#1947).
   * Loads all arenas/rounds in one DB query and all participant wallets in one
   * DB query, then performs bounded-concurrency chain reads within `budgetMs`.
   */
  async getArenaRecoveries(
    arenaIds: string[],
    options: BatchRecoveryOptions = {},
  ): Promise<ArenaCancellationRecovery[]> {
    const uniqueIds = [...new Set(arenaIds.filter(Boolean))];
    if (uniqueIds.length === 0) return [];

    const concurrency = Math.max(1, options.concurrency ?? 8);
    const deadline =
      options.budgetMs !== undefined && options.budgetMs > 0
        ? Date.now() + options.budgetMs
        : Number.POSITIVE_INFINITY;

    const arenas = await this.prisma.arena.findMany({
      where: { id: { in: uniqueIds }, network: getConfiguredNetwork() },
      include: { rounds: { orderBy: { roundNumber: "asc" } } },
    });
    if (arenas.length === 0) return [];

    const participantsByArena = new Map<string, Map<string, ParticipantStake>>();
    const allUserIds = new Set<string>();
    for (const arena of arenas) {
      const participants = collectParticipants(arena.rounds);
      participantsByArena.set(arena.id, participants);
      for (const userId of participants.keys()) {
        allUserIds.add(userId);
      }
    }

    const users = allUserIds.size
      ? await this.prisma.user.findMany({
          where: { id: { in: [...allUserIds] } },
        })
      : [];
    const walletById = new Map(users.map((u) => [u.id, u.walletAddress]));

    const arenaById = new Map(arenas.map((a) => [a.id, a]));
    const orderedArenas = uniqueIds
      .map((id) => arenaById.get(id))
      .filter((a): a is (typeof arenas)[number] => a !== undefined);

    const results: Array<ArenaCancellationRecovery | null> = new Array(
      orderedArenas.length,
    ).fill(null);

    let cursor = 0;
    const worker = async (): Promise<void> => {
      while (cursor < orderedArenas.length) {
        const idx = cursor++;
        const arena = orderedArenas[idx];
        const participants = participantsByArena.get(arena.id) ?? new Map();

        if (Date.now() >= deadline) {
          const unverifiedRecords: ParticipantRecovery[] = [
            ...participants.values(),
          ].map((p) => ({
            userId: p.userId,
            walletAddress: walletById.get(p.userId) ?? "",
            arenaId: arena.id,
            arenaName: `Arena ${arena.id.slice(0, 8)}`,
            totalStaked: p.totalStaked,
            recoveryStatus: "refundable",
            refundAmount: p.totalStaked,
            failureReason: "Verification budget exceeded; unverified partial result.",
          }));
          results[idx] = {
            ...this.buildArenaRecovery(arena, unverifiedRecords),
            verified: false,
          };
          continue;
        }

        const chainState = await this.arenaReader.readGameState(arena.id);
        if (!isVerifiedRead(chainState) || chainState.value !== "Cancelled") {
          continue;
        }

        const records = await Promise.all(
          [...participants.values()].map((participant) =>
            this.toRecovery(
              arena,
              participant,
              walletById.get(participant.userId) ?? "",
            ),
          ),
        );
        results[idx] = {
          ...this.buildArenaRecovery(arena, records),
          verified: true,
        };
      }
    };

    await Promise.all(
      Array.from({ length: Math.min(concurrency, orderedArenas.length) }, () =>
        worker(),
      ),
    );

    return results.filter((r): r is ArenaCancellationRecovery => r !== null);
  }

  async getUserRecoveryStatus(userId: string): Promise<ParticipantRecovery[]> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { walletAddress: true },
    });
    if (!user?.walletAddress) return [];

    const ledgerKey = `${userId}:${getConfiguredNetwork()}`;
    const cached = this.cache.get(ledgerKey);
    if (cached) return cached;

    const arenas = await this.prisma.arena.findMany({
      where: {
        network: getConfiguredNetwork(),
        OR: [{ status: "CANCELLED" }, { rounds: { some: { state: "CANCELLED" } } }],
      },
      include: { rounds: { orderBy: { roundNumber: "asc" } } },
    });

    const participating = arenas.filter((arena) => collectParticipants(arena.rounds).has(userId));
    const deadline = Date.now() + ONCHAIN_BUDGET_MS;

    const results = (
      await mapWithConcurrency(participating, ONCHAIN_CONCURRENCY, async (arena) => {
        const participant = collectParticipants(arena.rounds).get(userId);
        if (!participant) return null;
        if (Date.now() > deadline) {
          return {
            userId,
            walletAddress: user.walletAddress,
            arenaId: arena.id,
            arenaName: `Arena ${arena.id.slice(0, 8)}`,
            totalStaked: participant.totalStaked,
            recoveryStatus: "failed" as const,
            refundAmount: participant.totalStaked,
            failureReason: "On-chain verification budget exceeded; retry later.",
          };
        }
        const state = await this.arenaReader.readGameState(arena.id);
        if (!isVerifiedRead(state) || state.value !== "Cancelled") return null;
        return this.toRecovery(arena, participant, user.walletAddress);
      })
    ).filter((row): row is ParticipantRecovery => row !== null);

    this.cache.set(ledgerKey, results);
    return results;
  }

  private async toRecovery(
    arena: Arena,
    participant: ParticipantStake,
    walletAddress: string,
  ): Promise<ParticipantRecovery> {
    const status = walletAddress
      ? await this.arenaReader.readPlayerStatus(arena.id, walletAddress)
      : null;
    const recoveryStatus: RecoveryStatus = status && isVerifiedRead(status) && status.value.joined
      ? status.value.refundClaimed ? "confirmed" : "refundable"
      : "failed";
    return {
      userId: participant.userId,
      walletAddress,
      arenaId: arena.id,
      arenaName: `Arena ${arena.id.slice(0, 8)}`,
      totalStaked: participant.totalStaked,
      recoveryStatus,
      refundAmount: participant.totalStaked,
      ...(status && isVerifiedRead(status)
        ? status.value.joined ? {} : { failureReason: "Wallet is not recorded as a participant on-chain." }
        : { failureReason: "Could not verify refund status on-chain; retry later." }),
    };
  }

  private buildArenaRecovery(arena: Arena, participants: ParticipantRecovery[]): ArenaCancellationRecovery {
    const cancelledRound = (arena as Arena & { rounds?: Round[] }).rounds?.find((round) => round.state === "CANCELLED");
    return {
      arenaId: arena.id,
      arenaName: `Arena ${arena.id.slice(0, 8)}`,
      cancelledAt: (cancelledRound?.updatedAt ?? arena.updatedAt).toISOString(),
      participants,
      totalRefundable: participants.filter((p) => p.recoveryStatus === "refundable").reduce((sum, p) => sum + p.refundAmount, 0),
      totalRefunded: participants.filter((p) => p.recoveryStatus === "confirmed").reduce((sum, p) => sum + p.refundAmount, 0),
    };
  }
}

import type { PrismaClient, Prisma } from "@prisma/client";
import { Contract, Keypair, TransactionBuilder } from "@stellar/stellar-sdk";
import { StellarRpcGateway } from "../../../frontend/src/shared/lib/stellar/stellarRpcGateway";
import { env } from "../config/env";
import { getStellarConfig } from "../config/stellarConfig";
import { logger } from "../utils/logger";
import { getChainReaders } from "./chain";
import { hasReadValue } from "../types/onChainRead";
import { PushService } from "./pushService";
import { NotificationPreferencesService } from "./notificationPreferencesService";
import { WindDownStatus } from "@prisma/client";
import {
  findArenasToWindDown,
  windDownArenas,
  type WindDownCandidate,
  type WindDownProgress,
} from "./registryLifecycle";

/** A `submitted` arena is not re-driven until this long after its last attempt. */
const RESUBMIT_AFTER_MS = 10 * 60 * 1000;
const POLL_MS = 2_000;
const MAX_POLLS = 15;

export type WindDownSubmitter = (arenaId: string) => Promise<string>;

/**
 * Keeper signer for the permissionless `wind_down()` (#1973). Simulates and
 * assembles through the gateway (footprint + resource fee), signs with the
 * keeper key and waits for the ledger result. Returns the transaction hash.
 */
export function createWindDownSubmitter(gateway: StellarRpcGateway = new StellarRpcGateway()): WindDownSubmitter {
  return async (arenaId) => {
    const secret = env.ARENA_ADMIN_SECRET;
    if (!secret) throw new Error("ARENA_ADMIN_SECRET is not configured. Cannot submit wind_down.");
    const { networkPassphrase } = getStellarConfig();
    const signer = Keypair.fromSecret(secret);
    const account = await gateway.getAccount(signer.publicKey(), "WindDownKeeper.submit");
    const raw = new TransactionBuilder(account, { fee: "100", networkPassphrase })
      .addOperation(new Contract(arenaId).call("wind_down"))
      .setTimeout(60)
      .build();
    const prepared = await gateway.prepareTransaction(raw);
    prepared.sign(signer);

    const sent = await gateway.sendTransaction(prepared);
    if (sent.status !== "PENDING" && sent.status !== "DUPLICATE") {
      throw new Error(`wind_down send failed: ${sent.status}`);
    }
    for (let attempt = 0; attempt < MAX_POLLS; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      const result = await gateway.getTransaction(sent.hash);
      if (result.status === "SUCCESS") return sent.hash;
      if (result.status === "FAILED") throw new Error(`wind_down transaction failed: hash=${sent.hash}`);
    }
    throw new Error(`wind_down transaction not confirmed after ${MAX_POLLS} polls: hash=${sent.hash}`);
  };
}

export interface WindDownRecord {
  arenaId: string;
  disabled: unknown;
  status: WindDownStatus;
  attempts: number;
  txHash: string | null;
  lastError: string | null;
  updatedAt: Date;
}

/**
 * Scans for arenas with a disabled dependency, drives `wind_down`, persists
 * progress for the creator and operator consoles and tells the players their
 * stake is refundable. A scan is O(live arenas); each pass touches only the
 * affected arenas' rows.
 */
export class WindDownKeeper {
  constructor(
    private readonly prisma: PrismaClient,
    private submit?: WindDownSubmitter,
    private readonly now: () => number = Date.now,
  ) {}

  async runOnce(): Promise<WindDownProgress[]> {
    const { affected } = await findArenasToWindDown(this.prisma);
    if (affected.length === 0) return [];

    const rows = await this.prisma.arenaWindDown.findMany({
      where: { arenaId: { in: affected.map((a) => a.arenaId) } },
      select: { arenaId: true, status: true, updatedAt: true },
    });
    const recent = new Set(
      rows
        .filter((r) => r.status === WindDownStatus.submitted && this.now() - r.updatedAt.getTime() < RESUBMIT_AFTER_MS)
        .map((r) => r.arenaId),
    );
    const todo = affected.filter((a) => !recent.has(a.arenaId));

    const submit = (this.submit ??= createWindDownSubmitter());
    const hashes = new Map<string, string>();
    const progress = await windDownArenas(todo, async (arenaId) => {
      hashes.set(arenaId, await submit(arenaId));
    });

    for (const entry of progress) {
      const status = entry.outcome === "submitted" ? WindDownStatus.submitted : WindDownStatus.failed;
      await this.prisma.arenaWindDown.upsert({
        where: { arenaId: entry.arenaId },
        create: {
          arenaId: entry.arenaId,
          disabled: entry.disabled as Prisma.InputJsonValue,
          status,
          attempts: 1,
          txHash: hashes.get(entry.arenaId) ?? null,
          lastError: entry.error ?? null,
        },
        update: {
          disabled: entry.disabled as Prisma.InputJsonValue,
          status,
          attempts: { increment: 1 },
          txHash: hashes.get(entry.arenaId) ?? null,
          lastError: entry.error ?? null,
        },
      });
      if (entry.outcome === "submitted") await this.notifyPlayers(entry);
      else logger.warn({ arenaId: entry.arenaId, error: entry.error }, "wind_down submission failed");
    }
    return progress;
  }

  /** Best-effort: a push outage must never undo a completed wind-down. */
  private async notifyPlayers({ arenaId }: WindDownCandidate): Promise<void> {
    try {
      const players = await getChainReaders().arena.readPlayers(arenaId);
      if (!hasReadValue(players) || players.value.length === 0) return;
      const users = await this.prisma.user.findMany({
        where: { walletAddress: { in: players.value } },
        select: { id: true },
      });
      if (users.length === 0) return;
      await new PushService(this.prisma, new NotificationPreferencesService(this.prisma)).scheduleRoundPhasePushes({
        arenaId,
        roundNumber: 0,
        type: "refund-available",
        message: {
          title: "Arena cancelled",
          body: "A dependency of this arena was disabled. Your stake is refundable in your claim inbox.",
          url: `/arena/${arenaId}`,
          tag: `arena-${arenaId}-wind-down`,
        },
        userIds: users.map((u) => u.id),
      });
    } catch (error) {
      logger.warn({ arenaId, err: error }, "wind-down notification failed");
    }
  }

  /** Console view: newest first, keyset-paged on (updatedAt, arenaId) via arenaId cursor. */
  async list(limit: number, cursor?: string): Promise<{ items: WindDownRecord[]; nextCursor: string | null }> {
    const items = await this.prisma.arenaWindDown.findMany({
      orderBy: [{ updatedAt: "desc" }, { arenaId: "asc" }],
      take: limit + 1,
      ...(cursor ? { cursor: { arenaId: cursor }, skip: 1 } : {}),
    });
    const hasMore = items.length > limit;
    const page = hasMore ? items.slice(0, limit) : items;
    return { items: page, nextCursor: hasMore ? page[page.length - 1]!.arenaId : null };
  }

  async get(arenaId: string): Promise<WindDownRecord | null> {
    return this.prisma.arenaWindDown.findUnique({ where: { arenaId } });
  }
}

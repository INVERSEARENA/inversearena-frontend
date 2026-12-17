import type { PrismaClient } from "@prisma/client";
import type { Queue } from "bullmq";
import type { EmailJobPayload } from "../../queues/emailQueue";
import { emailIdempotencyKey } from "./emailChannel";
import type { EmailNotification } from "./emailTemplates";

/** How long before an arena's lobby closes its players are reminded. */
const ARENA_REMINDER_MS = 15 * 60_000;

export interface EnqueueEmailInput {
  /** Postgres user ids or wallet addresses. */
  recipients: string[];
  /** One email per user and key; the delivery ledger enforces it. */
  dedupeKey: string;
  notification: EmailNotification;
  delayMs?: number;
  notAfter?: Date;
}

/** Puts notification emails on the queue for users who can receive them. */
export class EmailNotifier {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly queue: Pick<Queue<EmailJobPayload>, "addBulk">,
  ) {}

  /** Returns how many emails were queued. Preferences are checked again at delivery. */
  async enqueue(input: EnqueueEmailInput): Promise<number> {
    const recipients = [...new Set(input.recipients)];
    if (recipients.length === 0) return 0;
    const subscribers = await this.prisma.notificationPreference.findMany({
      where: {
        emailEnabled: true,
        emailVerifiedAt: { not: null },
        user: { OR: [{ id: { in: recipients } }, { walletAddress: { in: recipients } }] },
      },
      select: { userId: true },
    });
    if (subscribers.length === 0) return 0;
    await this.queue.addBulk(
      subscribers.map(({ userId }) => ({
        name: "notification",
        data: {
          v: 1 as const,
          task: "notification" as const,
          userId,
          dedupeKey: input.dedupeKey,
          notification: input.notification,
          ...(input.notAfter ? { notAfter: input.notAfter.toISOString() } : {}),
        },
        opts: {
          jobId: emailIdempotencyKey(userId, input.dedupeKey),
          ...(input.delayMs ? { delay: input.delayMs } : {}),
        },
      })),
    );
    return subscribers.length;
  }

  async payoutReady(arenaId: string, winner: string): Promise<void> {
    await this.enqueue({
      recipients: [winner],
      dedupeKey: `email:payout-ready:${arenaId}`,
      notification: { kind: "payout-ready", arenaId },
    });
  }

  /** Remind players shortly before the lobby closes. Nothing is sent once it has. */
  async arenaStarting(
    arenaId: string,
    startsAt: Date,
    players: string[],
    now: Date = new Date(),
  ): Promise<void> {
    const untilStart = startsAt.getTime() - now.getTime();
    if (untilStart <= 0) return;
    const iso = startsAt.toISOString();
    await this.enqueue({
      recipients: players,
      // A host may move the deadline; the new time is worth telling.
      dedupeKey: `email:arena-starting:${arenaId}:${iso}`,
      notification: { kind: "arena-starting", arenaId, startsAt: iso },
      delayMs: Math.max(0, untilStart - ARENA_REMINDER_MS),
      notAfter: startsAt,
    });
  }
}

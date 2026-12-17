import { Queue, type JobsOptions } from "bullmq";
import { z } from "zod";
import { env } from "../config/env";
import { defineJob, JobEnvelopeSchema } from "./jobDefinition";

export const EMAIL_QUEUE = "email";

const envelope = JobEnvelopeSchema.extend({ v: z.literal(1) });
const isoDate = z.string().datetime();

const NotificationSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("payout-ready"), arenaId: z.string().min(1) }),
  z.object({ kind: z.literal("arena-starting"), arenaId: z.string().min(1), startsAt: isoDate }),
  z.object({
    kind: z.literal("weekly-digest"),
    periodStart: isoDate,
    periodEnd: isoDate,
    gamesPlayed: z.number(),
    gamesWon: z.number(),
    winRate: z.number(),
    netYieldEarned: z.string(),
    unclaimedCount: z.number(),
  }),
]);

/** Jobs name the user and never the address, so no PII is kept in Redis. */
const EmailJobSchema = z.discriminatedUnion("task", [
  envelope.extend({ task: z.literal("verification"), userId: z.string().min(1) }),
  envelope.extend({
    task: z.literal("notification"),
    userId: z.string().min(1),
    dedupeKey: z.string().min(1),
    notification: NotificationSchema,
    /** Not worth sending after this time. */
    notAfter: isoDate.optional(),
  }),
  envelope.extend({ task: z.literal("run-digest") }),
]);
export type EmailJobPayload = z.infer<typeof EmailJobSchema>;

export const EmailJob = defineJob("email", 1, EmailJobSchema);

export function emailQueueConnection() {
  return { url: env.REDIS_URL ?? "redis://localhost:6379" };
}

/**
 * Attempts back off from 30 seconds and go on for about a day and a half, so
 * a provider outage delays mail instead of dropping it.
 */
export const EMAIL_JOB_OPTIONS = {
  attempts: 13,
  backoff: { type: "exponential", delay: 30_000 },
  removeOnComplete: 1_000,
  removeOnFail: 1_000,
} satisfies JobsOptions;

export function createEmailQueue(): Queue<EmailJobPayload> {
  return new Queue<EmailJobPayload>(EMAIL_QUEUE, {
    connection: emailQueueConnection(),
    defaultJobOptions: EMAIL_JOB_OPTIONS,
  });
}

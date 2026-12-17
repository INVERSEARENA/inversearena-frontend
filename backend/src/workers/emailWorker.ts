import { Worker, type Job } from "bullmq";
import type { PrismaClient } from "@prisma/client";
import { env } from "../config/env";
import {
  EMAIL_QUEUE,
  EmailJob,
  emailQueueConnection,
  type EmailJobPayload,
} from "../queues/emailQueue";
import { EmailChannel, EmailSubscriptionStore } from "../services/email/emailChannel";
import { CATEGORY_BY_KIND } from "../services/email/emailTemplates";
import type { EmailRuntime } from "../services/email/emailRuntime";
import { NotificationDispatcher } from "../services/notificationChannels";
import { NotificationPreferencesService } from "../services/notificationPreferencesService";
import { PushService } from "../services/pushService";
import { WeeklyDigestService } from "../services/weeklyDigestService";
import { logger } from "../utils/logger";

const DEFAULT_DIGEST_CRON = "0 9 * * 1";

export type EmailJobHandler = (data: unknown) => Promise<void>;

/** Runs one email job. Throws when it should be attempted again. */
export function createEmailJobHandler(
  prisma: PrismaClient,
  { config, addresses }: Pick<EmailRuntime, "config" | "addresses">,
  deps: { runDigest: () => Promise<unknown>; now?: () => Date },
): EmailJobHandler {
  const dispatcher = new NotificationDispatcher(new NotificationPreferencesService(prisma));
  const channel = new EmailChannel(config);
  const store = new EmailSubscriptionStore(prisma, addresses);

  return async (data) => {
    const job = EmailJob.parse(data);
    if (!job) {
      logger.error({ queue: EMAIL_QUEUE }, "Discarded email job with an invalid payload");
      return;
    }
    if (job.task === "verification") return addresses.sendVerification(job.userId);
    if (job.task === "run-digest") {
      await deps.runDigest();
      return;
    }

    const now = deps.now?.() ?? new Date();
    if (job.notAfter && now >= new Date(job.notAfter)) return;
    const result = await dispatcher.dispatch({
      userId: job.userId,
      preferenceType: CATEGORY_BY_KIND[job.notification.kind],
      dedupeKey: job.dedupeKey,
      channel,
      store,
      message: { notification: job.notification, dedupeKey: job.dedupeKey },
    });
    if (result.retryable > 0) throw new Error("Email provider is unavailable; delivery will be retried");
  };
}

/** Log a failed attempt; after the last one, close the ledger entry. */
export async function handleEmailJobFailure(
  prisma: PrismaClient,
  job: Pick<Job<EmailJobPayload>, "id" | "data" | "opts" | "attemptsMade"> | undefined,
  error: Error,
): Promise<void> {
  const final = !job || job.attemptsMade >= (job.opts.attempts ?? 1);
  logger[final ? "error" : "warn"](
    { jobId: job?.id, task: job?.data.task, attemptsMade: job?.attemptsMade, err: error },
    final ? "Email job failed for good" : "Email job failed; it will be retried",
  );
  if (final && job?.data.task === "notification") {
    const { userId, dedupeKey } = job.data;
    await new NotificationPreferencesService(prisma).failPending(
      userId,
      dedupeKey,
      "email",
      error.message,
    );
  }
}

/** Start delivering email on this process and schedule the weekly digest. */
export async function startEmailWorker(
  prisma: PrismaClient,
  runtime: EmailRuntime,
): Promise<{ close: () => Promise<void> }> {
  const preferences = new NotificationPreferencesService(prisma);
  const digest = new WeeklyDigestService(
    prisma,
    preferences,
    new PushService(prisma, preferences),
    undefined,
    runtime.notifier,
  );
  const handle = createEmailJobHandler(prisma, runtime, {
    runDigest: () => digest.runWeeklyDigestBatch(),
  });
  const worker = new Worker<EmailJobPayload>(EMAIL_QUEUE, (job) => handle(job.data), {
    connection: emailQueueConnection(),
    concurrency: 5,
    limiter: { max: 10, duration: 1_000 },
  });
  worker.on("failed", (job, error) => {
    handleEmailJobFailure(prisma, job, error).catch((err: unknown) =>
      logger.error({ err }, "Could not record a failed email delivery"),
    );
  });
  worker.on("error", (err) => logger.error({ err }, "Email worker error"));

  // Every replica registers the same schedule; BullMQ runs it once.
  await runtime.queue.upsertJobScheduler(
    "weekly-digest",
    { pattern: env.EMAIL_DIGEST_CRON ?? DEFAULT_DIGEST_CRON, tz: "UTC" },
    { name: "run-digest", data: { v: 1, task: "run-digest" }, opts: { attempts: 3 } },
  );

  return {
    close: async () => {
      await worker.close();
      await runtime.queue.close();
    },
  };
}

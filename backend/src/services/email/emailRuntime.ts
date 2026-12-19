import type { PrismaClient } from "@prisma/client";
import { prisma as defaultPrisma } from "../../db/prisma";
import { consumeRateLimitKeys, getRateLimiter, getRoutePolicy } from "@inversearena/rate-limit";
import { redis } from "../../cache/redisClient";
import { createEmailQueue, type EmailJobPayload } from "../../queues/emailQueue";
import type { Queue } from "bullmq";
import { EmailAddressService } from "./emailAddressService";
import { EmailNotifier } from "./emailNotifier";
import { emailConfigFromEnv, type EmailConfig } from "./emailProvider";

export interface EmailRuntime {
  config: EmailConfig;
  queue: Queue<EmailJobPayload>;
  addresses: EmailAddressService;
  notifier: EmailNotifier;
}

async function limitVerification(keys: string[]): Promise<number | null> {
  const policy = getRoutePolicy("EMAIL_VERIFICATION");
  const result = await consumeRateLimitKeys(
    getRateLimiter(policy, redis),
    keys,
    policy.durationSeconds,
  );
  return result.allowed ? null : result.retryAfterSeconds;
}

let runtime: EmailRuntime | null | undefined;

/** This process's email setup, created on first use. Null when not configured. */
export function getEmailRuntime(prisma: PrismaClient = defaultPrisma): EmailRuntime | null {
  if (runtime !== undefined) return runtime;
  const config = emailConfigFromEnv();
  if (!config) return (runtime = null);
  const queue = createEmailQueue();
  runtime = {
    config,
    queue,
    addresses: new EmailAddressService(prisma, config, {
      enqueueVerification: async (userId) => {
        await queue.add("verification", { v: 1, task: "verification", userId });
      },
      limit: limitVerification,
    }),
    notifier: new EmailNotifier(prisma, queue),
  };
  return runtime;
}

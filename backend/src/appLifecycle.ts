import type { Server } from "http";
import type { Queue } from "bullmq";
import { logger } from "./utils/logger";
import { prisma } from "./db/prisma";
import { mongoose } from "./db/connection";
import { redis } from "./cache/redisClient";
import { shutdownTracing } from "./tracing";

import type { WorkerRegistry } from "./workers/workerHarness";

export interface ApplicationResources {
  httpServer: Server;
  txQueue?: Queue;
  stopWorkers?: () => Promise<void>;
  workerRegistry?: WorkerRegistry;
  shutdownDeadlineMs?: number;
}

let shuttingDown = false;

/** Owns shutdown ordering; startup wiring remains in index.ts. */
export async function shutdownApplication(resources: ApplicationResources): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  await new Promise<void>((resolve, reject) => {
    resources.httpServer.close((error) => (error ? reject(error) : resolve()));
  });
  if (resources.workerRegistry) {
    await resources.workerRegistry.stopAll(resources.shutdownDeadlineMs ?? 10_000);
  }
  await resources.stopWorkers?.();
  await resources.txQueue?.close();
  await Promise.allSettled([redis.quit(), prisma.$disconnect(), mongoose.disconnect()]);
  logger.info("InverseArena backend stopped");
  await shutdownTracing();
}

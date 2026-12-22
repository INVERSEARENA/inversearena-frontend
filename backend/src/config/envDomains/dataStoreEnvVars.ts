import { z } from "zod";
import type { EnvVarSpec } from "../envSpec";
import { accountId, contractId, csv, decimal, flag, int, isoTimestamp, kid, rateLimit, rotation, secretSeed, text, url } from "../envSpec";

export const dataStoreEnvVars = {
  DATABASE_URL: {
    section: "Data stores",
    description: "PostgreSQL connection string (Prisma).",
    example: "postgresql://postgres:postgres@localhost:5432/inversearena?schema=public",
    required: true,
    secret: true,
    schema: url,
  },
  MONGODB_URI: {
    section: "Data stores",
    description: "MongoDB connection string for transactions and intents.",
    example: "mongodb://localhost:27017/inversearena",
    required: true,
    secret: true,
    schema: url,
  },
  REDIS_URL: {
    section: "Data stores",
    description: "Redis for caching, queues and the shared rate limit.",
    example: "redis://localhost:6379",
    default: "redis://localhost:6379",
    secret: true,
    schema: url,
  },
  PROCESS_ROLE: {
    section: "Data stores",
    description: "What this process runs; picks its database pool defaults.",
    default: "API",
    schema: z.enum(["API", "WORKER", "RECONCILER", "BACKFILL", "MIGRATION"]),
  },
  DB_POOL_SIZE: { section: "Data stores", description: "Overrides the role's Prisma connection limit.", schema: int(1) },
  DB_POOL_TIMEOUT: { section: "Data stores", description: "Overrides the role's Prisma pool timeout, in seconds.", schema: int(1) },
  DB_CONNECTION_TIMEOUT: {
    section: "Data stores",
    description: "Prisma connection timeout, in seconds.",
    default: "10",
    schema: int(1),
  },
} satisfies Record<string, EnvVarSpec>;

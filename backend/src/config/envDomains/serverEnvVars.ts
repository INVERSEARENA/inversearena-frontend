import { z } from "zod";
import type { EnvVarSpec } from "../envSpec";
import { accountId, contractId, csv, decimal, flag, int, isoTimestamp, kid, rateLimit, rotation, secretSeed, text, url } from "../envSpec";

export const serverEnvVars = {
  LOAD_TEST_BYPASS_KEY: {
    section: "Server",
    description: "Test-only load-test bypass key. Refused by boot in production.",
    secret: true,
    schema: text,
  },
  NODE_ENV: {
    section: "Server",
    description: "Runtime mode. `test` relaxes the Stellar RPC defaults used by unit tests.",
    example: "development",
    schema: z.enum(["development", "production", "test"]),
  },
  LOAD_TEST_BYPASS_KEY: {
    section: "Server",
    description:
      "Requests sending this key in `X-Load-Test-Key` skip rate limits, for load tests only (#1784). At least 16 characters; refused in production.",
    secret: true,
    schema: text,
  },
  PLAYER_LIMITS_INCREASE_COOLDOWN_HOURS: {
    section: "Server",
    description: "Hours before a raised player limit takes effect.",
    default: "24",
    schema: decimal(0),
  },
  PORT: { section: "Server", description: "HTTP port.", example: "3001", default: "3001", schema: int(1, 65_535) },
  LOG_LEVEL: {
    section: "Server",
    description: "pino log level.",
    default: "info",
    schema: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]),
  },
  ALLOWED_ORIGINS: {
    section: "Server",
    description: "Comma-separated origins allowed by CORS. Empty allows none.",
    example: "http://localhost:3000",
    schema: csv(url, "URLs"),
  },
  PUBLIC_WEB_ORIGIN: {
    section: "Server",
    description: "Public origin of the web app, used in sign-in messages.",
    default: "https://app.inversearena.com",
    schema: url,
  },
  SENTRY_DSN: {
    section: "Server",
    description: "Sentry DSN for error reporting. Leave unset to disable.",
    schema: url,
  },
  WEBHOOK_ALLOWED_PORTS: {
    section: "Webhooks",
    description: "Comma-separated ports that outbound webhook subscriptions may use (#1881).",
    default: "443,8443",
    schema: csv(int(1, 65_535), "ports"),
  },
} satisfies Record<string, EnvVarSpec>;

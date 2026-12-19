import { checkRotationReadiness, type RotationReadiness, type SecretPurpose } from "./secretKeyring";
import { tokenKeyReadiness } from "./tokenSigning";
import { getTreasuryConfig } from "./treasuryConfig";
import { getOracleFreshnessConfig } from "./oracleFreshnessConfig";
import { logger } from "../utils/logger";
import { processEnv } from "./env";

export function validateConfig(): void {
  const apiKey = processEnv.ADMIN_API_KEY ?? "";
  if (apiKey === "change-me-in-production") {
    throw new Error(
      "ADMIN_API_KEY must be changed from the default value"
    );
  }
  if (apiKey.length < 32) {
    throw new Error(
      "ADMIN_API_KEY must be at least 32 characters to resist " +
        "brute-force and timing attacks"
    );
  }

  const ttl = parseInt(processEnv.ADMIN_TOKEN_TTL_SECONDS ?? "", 10);
  if (Number.isFinite(ttl) && ttl > 0 && ttl < 300) {
    throw new Error(
      "ADMIN_TOKEN_TTL_SECONDS must be at least 300 seconds (5 minutes) " +
        "or 0 for API key auth (no expiring tokens)"
    );
  }

  assertSecretRotationReadiness();

  // #1511: fail fast on a malformed treasury/reconciliation config rather
  // than discovering it the first time a reconciliation run tries to use it.
  getTreasuryConfig();
  // #1512: fail fast on an invalid oracle freshness policy (warn threshold
  // above max age, or either non-positive) rather than discovering it the
  // first time a yield-dependent mutation tries to use it.
  getOracleFreshnessConfig();
}

/**
 * Boot-time secret rotation readiness (#1456): fail fast on a keyring that
 * would reject valid traffic or accept keys indefinitely, and log the
 * rotation state so operators can confirm an overlap window is open/closed.
 */
export function assertSecretRotationReadiness(
  env: Record<string, string | undefined> = processEnv,
  now: Date = new Date(),
): RotationReadiness[] {
  const purposes: SecretPurpose[] = ["jwt", "webhook"];
  const reports = purposes.map((purpose) => checkRotationReadiness(purpose, env, now));
  for (const report of reports) {
    const { errors, warnings, ...state } = report;
    logger.info({ event: "secret_rotation_readiness", ...state, warnings }, "secret rotation readiness");
    for (const warning of warnings) logger.warn({ event: "secret_rotation_warning", purpose: report.purpose }, warning);
  }
  const errors = reports.flatMap((report) => report.errors);
  if (errors.length > 0) throw new Error(`Secret rotation misconfigured: ${errors.join("; ")}`);
  // #1966: derived purpose keys rotate with the JWT keyring. Log the effective
  // kid per token purpose so operators can confirm every purpose sees the same
  // current/previous overlap window.
  logger.info(
    { event: "token_key_readiness", purposes: tokenKeyReadiness(now) },
    "token purpose key readiness",
  );
  return reports;
}

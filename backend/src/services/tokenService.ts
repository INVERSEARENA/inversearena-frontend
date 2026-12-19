/**
 * Centralized, purpose-scoped JWT signing and verification (#1966).
 *
 * Every JWT in the backend — access, refresh, server-time, and Web Push VAPID —
 * is minted and verified through this module. Direct `jsonwebtoken` calls
 * elsewhere in `src/` are banned by `scripts/check-jwt-usage.mjs` (`pnpm lint`).
 *
 * Security invariants:
 * - Each symmetric token purpose (`access`, `refresh`, `server-time`) uses its
 *   own dedicated keyring (`JWT_*_SECRET`) or an HKDF-SHA256 subkey derived
 *   from `JWT_SECRET`, so a token minted for one purpose can never verify
 *   under another.
 * - Every minted token carries explicit `iss`, `aud`, and header `typ` claims.
 * - Every verification pins `algorithms: ["HS256"]` (rejecting `alg: none` and
 *   algorithm confusion) and checks both `aud` and header `typ`.
 * - Shared clock-skew tolerance (`JWT_CLOCK_TOLERANCE_SECONDS`, default 5s)
 *   applies uniformly across all verified purposes.
 */
import jwt, { type JwtPayload as RawJwtPayload, type SignOptions } from "jsonwebtoken";
import { env } from "../config/env";
import {
  getKeyring,
  getPurposeKeyring,
  recordVerification,
  verificationCandidates,
  type JwtSecretPurpose,
} from "../config/secretKeyring";

export type KeyringTokenPurpose = "access" | "refresh" | "server-time";
export type TokenPurpose = KeyringTokenPurpose | "push-vapid";

export const TOKEN_ISSUER = "inversearena";
export const PINNED_SYMMETRIC_ALGORITHM = "HS256" as const;
export const PINNED_VAPID_ALGORITHM = "ES256" as const;

interface PurposePolicy {
  secretPurpose: JwtSecretPurpose;
  audience: string;
  typ: string;
}

export const TOKEN_PURPOSE_POLICY: Record<KeyringTokenPurpose, PurposePolicy> = {
  access: {
    secretPurpose: "jwt_access",
    audience: "access",
    typ: "access+jwt",
  },
  refresh: {
    secretPurpose: "jwt_refresh",
    audience: "refresh",
    typ: "refresh+jwt",
  },
  "server-time": {
    secretPurpose: "jwt_server_time",
    audience: "server-time",
    typ: "server-time+jwt",
  },
};

export type TokenVerificationFailureReason =
  | "unconfigured"
  | "unknown_kid"
  | "bad_signature"
  | "expired"
  | "malformed"
  | "wrong_purpose";

export class TokenVerificationError extends Error {
  constructor(
    public readonly reason: TokenVerificationFailureReason,
    message: string,
  ) {
    super(message);
    this.name = "TokenVerificationError";
  }
}

export interface SignKeyringTokenOptions {
  expiresIn?: SignOptions["expiresIn"];
}

export interface SignVapidTokenOptions {
  /** Push service origin (e.g. `https://fcm.googleapis.com`). */
  audience: string;
  /** PEM-encoded EC P-256 private key for VAPID ES256 signing. */
  privateKey: string;
  expiresIn?: SignOptions["expiresIn"];
}

export interface VerifyTokenOptions {
  /** Override the shared clock-skew tolerance (seconds). */
  clockTolerance?: number;
  /**
   * Compatibility window for pre-#1966 legacy tokens minted directly with
   * `JWT_SECRET` without `aud`/`iss`/`typ` claims. Only accepts tokens whose
   * payload `type` matches the requested purpose and that carry no `aud`/`iss`
   * claims, so modern tokens from another purpose are never accepted.
   */
  allowLegacy?: boolean;
  /** Optional clock reference for rotation overlap checks (tests). */
  now?: Date;
}

export function getClockToleranceSeconds(): number {
  const raw = env.JWT_CLOCK_TOLERANCE_SECONDS;
  if (raw === undefined) return 5;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 5;
}

export function signToken(
  purpose: KeyringTokenPurpose,
  claims: object,
  opts?: SignKeyringTokenOptions,
): string;
export function signToken(
  purpose: "push-vapid",
  claims: object,
  opts: SignVapidTokenOptions,
): string;
export function signToken(
  purpose: TokenPurpose,
  claims: object,
  opts?: SignKeyringTokenOptions | SignVapidTokenOptions,
): string {
  if (purpose === "push-vapid") {
    const vapidOpts = opts as SignVapidTokenOptions | undefined;
    if (!vapidOpts?.privateKey || !vapidOpts?.audience) {
      throw new Error("push-vapid token signing requires privateKey and audience");
    }
    const signOpts: SignOptions = {
      algorithm: PINNED_VAPID_ALGORITHM,
      audience: vapidOpts.audience,
      ...(vapidOpts.expiresIn !== undefined ? { expiresIn: vapidOpts.expiresIn } : {}),
    };
    return jwt.sign({ ...claims }, vapidOpts.privateKey, signOpts);
  }

  const policy = TOKEN_PURPOSE_POLICY[purpose];
  const keyring = getPurposeKeyring(policy.secretPurpose);
  if (!keyring) {
    throw new TokenVerificationError("unconfigured", `Signing key for ${purpose} tokens is not configured`);
  }

  const keyringOpts = opts as SignKeyringTokenOptions | undefined;
  const signOpts: SignOptions = {
    algorithm: PINNED_SYMMETRIC_ALGORITHM,
    keyid: keyring.current.kid,
    audience: policy.audience,
    issuer: TOKEN_ISSUER,
    header: {
      alg: PINNED_SYMMETRIC_ALGORITHM,
      typ: policy.typ,
    },
    ...(keyringOpts?.expiresIn !== undefined ? { expiresIn: keyringOpts.expiresIn } : {}),
  };

  return jwt.sign({ ...claims }, keyring.current.secret, signOpts);
}

/**
 * Verify a symmetric purpose-scoped JWT with pinned HS256 algorithm,
 * mandatory `aud`/`iss`/`typ` checks, rotation overlap support, and optional
 * legacy-token fallback during rollout.
 */
export function verifyToken<T extends object = RawJwtPayload>(
  purpose: KeyringTokenPurpose,
  token: string,
  opts: VerifyTokenOptions = {},
): T {
  const policy = TOKEN_PURPOSE_POLICY[purpose];
  const keyring = getPurposeKeyring(policy.secretPurpose);
  if (!keyring) {
    throw new TokenVerificationError("unconfigured", `Verification key for ${purpose} tokens is not configured`);
  }

  const decoded = jwt.decode(token, { complete: true });
  if (!decoded || typeof decoded !== "object" || !decoded.header || typeof decoded.payload !== "object" || decoded.payload === null) {
    throw new TokenVerificationError("malformed", "Malformed JWT");
  }

  const headerAlg = decoded.header.alg;
  if (headerAlg !== PINNED_SYMMETRIC_ALGORITHM) {
    recordVerification(policy.secretPurpose, "bad_signature", "none", typeof decoded.header.kid === "string" ? decoded.header.kid : undefined);
    throw new TokenVerificationError("bad_signature", `Disallowed JWT algorithm: ${String(headerAlg)}`);
  }

  const kid = typeof decoded.header.kid === "string" ? decoded.header.kid : undefined;
  const headerTyp = typeof decoded.header.typ === "string" ? decoded.header.typ : undefined;
  const clockTolerance = opts.clockTolerance ?? getClockToleranceSeconds();
  const now = opts.now ?? new Date();

  const rawPayload = decoded.payload as RawJwtPayload;
  const isLegacyShape =
    opts.allowLegacy === true &&
    rawPayload.aud === undefined &&
    rawPayload.iss === undefined &&
    (headerTyp === undefined || headerTyp === "JWT");

  if (isLegacyShape) {
    return verifyLegacyToken<T>(purpose, token, kid, clockTolerance, now);
  }

  // Reject tokens explicitly minted for a different purpose before hitting keys.
  if (headerTyp !== policy.typ || rawPayload.aud !== policy.audience) {
    recordVerification(policy.secretPurpose, "bad_signature", "none", kid);
    throw new TokenVerificationError(
      "wrong_purpose",
      `JWT purpose mismatch: expected typ=${policy.typ} aud=${policy.audience}`,
    );
  }

  const candidates = verificationCandidates(keyring, kid, now);
  if (candidates.length === 0) {
    recordVerification(policy.secretPurpose, "unknown_kid", "none", kid);
    throw new TokenVerificationError("unknown_kid", "Unknown JWT key id");
  }

  for (const key of candidates) {
    try {
      const payload = jwt.verify(token, key.secret, {
        algorithms: [PINNED_SYMMETRIC_ALGORITHM],
        audience: policy.audience,
        issuer: TOKEN_ISSUER,
        clockTolerance,
      }) as T;
      recordVerification(policy.secretPurpose, "accepted", key.slot, kid);
      return payload;
    } catch (err) {
      if (err instanceof jwt.TokenExpiredError) {
        throw new TokenVerificationError("expired", "JWT has expired");
      }
      // Try next candidate key during rotation overlap.
    }
  }

  recordVerification(policy.secretPurpose, "bad_signature", "none", kid);
  throw new TokenVerificationError("bad_signature", "Invalid JWT signature");
}

function verifyLegacyToken<T extends object>(
  purpose: KeyringTokenPurpose,
  token: string,
  kid: string | undefined,
  clockTolerance: number,
  now: Date,
): T {
  const legacyKeyring = getKeyring("jwt");
  if (!legacyKeyring) {
    throw new TokenVerificationError("unconfigured", "Legacy JWT keyring is not configured");
  }

  const candidates = verificationCandidates(legacyKeyring, kid, now);
  if (candidates.length === 0) {
    recordVerification("jwt", "unknown_kid", "none", kid);
    throw new TokenVerificationError("unknown_kid", "Unknown JWT key id");
  }

  for (const key of candidates) {
    try {
      const payload = jwt.verify(token, key.secret, {
        algorithms: [PINNED_SYMMETRIC_ALGORITHM],
        clockTolerance,
      }) as Record<string, unknown>;

      // Legacy compatibility only accepts auth tokens whose `type` matches
      // the requested purpose and never accepts tokens with aud/iss set.
      if (payload.aud !== undefined || payload.iss !== undefined || payload.type !== purpose) {
        recordVerification("jwt", "bad_signature", "none", kid);
        throw new TokenVerificationError("wrong_purpose", `Legacy token is not a ${purpose} token`);
      }

      recordVerification("jwt", "accepted", key.slot, kid);
      return payload as T;
    } catch (err) {
      if (err instanceof TokenVerificationError) throw err;
      if (err instanceof jwt.TokenExpiredError) {
        throw new TokenVerificationError("expired", "JWT has expired");
      }
    }
  }

  recordVerification("jwt", "bad_signature", "none", kid);
  throw new TokenVerificationError("bad_signature", "Invalid JWT signature");
}

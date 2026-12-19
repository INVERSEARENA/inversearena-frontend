/**
 * Purpose-bound token signing and verification (#1966).
 *
 * Every token kind gets its own key, derived with HKDF-SHA256 from the JWT
 * keyring (`JWT_SECRET` / `JWT_SECRET_PREVIOUS`) and its own mandatory
 * `aud`/`typ` claims. Access, refresh and server-time tokens never share key
 * material or claims, so a token minted for one purpose cannot verify as
 * another. Rotation overlaps work per purpose because the base keyring kid
 * selection is unchanged while the HKDF info binds the purpose.
 *
 * Legacy access/refresh tokens (signed directly with `JWT_SECRET`, no
 * `aud`/`typ`) remain accepted for the rollout window. New tokens always
 * carry both claims.
 *
 * Direct `jwt.sign` / `jwt.verify` calls outside this module are rejected by
 * the backend lint check (`backend/scripts/check-no-direct-jwt.mjs`).
 */

import { createPublicKey, hkdfSync } from "crypto";
import jwt from "jsonwebtoken";
import { getKeyring, recordVerification, verificationCandidates } from "./secretKeyring";
import { env } from "./env";

export const TOKEN_PURPOSES = ["access", "refresh", "server-time", "push-vapid"] as const;
export type TokenPurpose = (typeof TOKEN_PURPOSES)[number];

export const TOKEN_AUDIENCE: Record<TokenPurpose, string> = {
  access: "inversearena:access",
  refresh: "inversearena:refresh",
  "server-time": "server-time",
  "push-vapid": "inversearena:push-vapid",
};

export const TOKEN_TYP: Record<TokenPurpose, string> = {
  access: "inversearena-access+jwt",
  refresh: "inversearena-refresh+jwt",
  "server-time": "inversearena-server-time+jwt",
  "push-vapid": "vapid+jwt",
};

/** Shared clock-skew tolerance across all token purposes. */
export const CLOCK_TOLERANCE_SECONDS = 30;

const HKDF_SALT = Buffer.from("inversearena-token-signing-v1", "utf8");

export type TokenVerificationErrorReason =
  | "malformed"
  | "expired"
  | "unknown_kid"
  | "bad_signature"
  | "wrong_purpose";

export class TokenVerificationError extends Error {
  constructor(
    public readonly reason: TokenVerificationErrorReason,
    message: string,
  ) {
    super(message);
    this.name = "TokenVerificationError";
  }
}

export interface SignTokenOptions {
  expiresIn?: jwt.SignOptions["expiresIn"];
  /** VAPID signs with the push key; callers may inject the PEM for tests. */
  signingKey?: string;
}

/** Derive the purpose-specific HMAC key from one base secret. */
export function derivePurposeSecret(baseSecret: string, purpose: TokenPurpose): Buffer {
  const info = Buffer.from(`purpose:${purpose}:${TOKEN_AUDIENCE[purpose]}`, "utf8");
  const derived = hkdfSync("sha256", Buffer.from(baseSecret, "utf8"), HKDF_SALT, info, 32);
  return Buffer.from(derived);
}

/** Stable, non-reversible fingerprint of a derived purpose key, for boot logs. */
export function derivePurposeKeyId(baseSecret: string, purpose: TokenPurpose, baseKid: string): string {
  return `${baseKid}:${purpose}`;
}

function signVapidToken(claims: Record<string, unknown>, options: SignTokenOptions): string {
  const signingKey = options.signingKey ?? env.VAPID_PRIVATE_KEY;
  if (!signingKey) {
    throw new Error("VAPID_PRIVATE_KEY must be set to sign push-vapid tokens");
  }
  const audience = claims.aud;
  if (typeof audience !== "string" || audience.length === 0) {
    throw new Error("push-vapid tokens require an aud claim");
  }
  const payload = { ...claims, typ: TOKEN_TYP["push-vapid"] };
  const signOptions: jwt.SignOptions = { algorithm: "ES256" };
  if (options.expiresIn !== undefined) signOptions.expiresIn = options.expiresIn;
  return jwt.sign(payload, signingKey, signOptions);
}

/**
 * Sign a token for one purpose with that purpose's key and mandatory claims.
 * Claims cannot override `aud`/`typ`: the purpose values win.
 */
export function signToken(
  purpose: TokenPurpose,
  claims: Record<string, unknown>,
  options: SignTokenOptions = {},
): string {
  if (purpose === "push-vapid") {
    return signVapidToken(claims, options);
  }

  const keyring = getKeyring("jwt");
  if (!keyring) {
    throw new Error("JWT_SECRET must be set and at least 32 characters");
  }

  const payload = {
    ...claims,
    aud: TOKEN_AUDIENCE[purpose],
    typ: TOKEN_TYP[purpose],
  };
  const signOptions: jwt.SignOptions = {
    algorithm: "HS256",
    keyid: keyring.current.kid,
  };
  if (options.expiresIn !== undefined) signOptions.expiresIn = options.expiresIn;

  return jwt.sign(payload, derivePurposeSecret(keyring.current.secret, purpose), signOptions);
}

interface DecodedToken {
  header: { kid?: unknown; alg?: unknown };
  payload: Record<string, unknown>;
}

function decodeToken(token: string): DecodedToken {
  const decoded = jwt.decode(token, { complete: true });
  if (!decoded || typeof decoded === "string" || typeof decoded.payload !== "object" || decoded.payload === null) {
    throw new TokenVerificationError("malformed", "Malformed token");
  }
  const payload = decoded.payload as Record<string, unknown>;
  return {
    header: {
      kid: typeof decoded.header.kid === "string" ? decoded.header.kid : undefined,
      alg: decoded.header.alg,
    },
    payload,
  };
}

function verifyVapidToken(token: string, decoded: DecodedToken): Record<string, unknown> {
  if (decoded.header.alg !== "ES256") {
    throw new TokenVerificationError("bad_signature", "push-vapid tokens must use ES256");
  }
  const privateKey = env.VAPID_PRIVATE_KEY;
  if (!privateKey) {
    throw new TokenVerificationError("bad_signature", "VAPID key is not configured");
  }
  try {
    const payload = jwt.verify(token, createPublicKey(privateKey), {
      algorithms: ["ES256"],
      clockTolerance: CLOCK_TOLERANCE_SECONDS,
    }) as Record<string, unknown>;
    if (payload.typ !== TOKEN_TYP["push-vapid"] || typeof payload.aud !== "string" || payload.aud.length === 0) {
      throw new TokenVerificationError("wrong_purpose", "Token has the wrong audience or type");
    }
    return payload;
  } catch (error) {
    if (error instanceof TokenVerificationError) throw error;
    if (error instanceof jwt.TokenExpiredError) {
      throw new TokenVerificationError("expired", "Token expired");
    }
    throw new TokenVerificationError("bad_signature", "Invalid token signature");
  }
}

/**
 * Verify a token for exactly one purpose. Pins the algorithm and checks both
 * `aud` and `typ`. Unknown/retired kids are rejected without trying other
 * keys; during a rotation overlap the previous key is tried when it is still
 * live and selected by kid (or when a legacy token has no kid).
 */
export function verifyToken(purpose: TokenPurpose, token: string): Record<string, unknown> {
  let decoded: DecodedToken;
  try {
    decoded = decodeToken(token);
  } catch (error) {
    if (error instanceof TokenVerificationError) throw error;
    throw new TokenVerificationError("malformed", "Malformed token");
  }

  if (purpose === "push-vapid") {
    return verifyVapidToken(token, decoded);
  }

  const keyring = getKeyring("jwt");
  if (!keyring) {
    throw new TokenVerificationError("bad_signature", "JWT keyring is not configured");
  }

  const kid = decoded.header.kid;
  const candidates = verificationCandidates(keyring, kid);
  if (candidates.length === 0) {
    recordVerification("jwt", "unknown_kid", "none", kid);
    throw new TokenVerificationError("unknown_kid", "Unknown JWT key id");
  }

  const expectedAud = TOKEN_AUDIENCE[purpose];
  const expectedTyp = TOKEN_TYP[purpose];
  const hasPurposeClaims = decoded.payload.aud !== undefined || decoded.payload.typ !== undefined;

  let expired = false;

  // Current and previous purpose-derived keys.
  for (const key of candidates) {
    try {
      const payload = jwt.verify(token, derivePurposeSecret(key.secret, purpose), {
        algorithms: ["HS256"],
        clockTolerance: CLOCK_TOLERANCE_SECONDS,
      }) as Record<string, unknown>;
      if (payload.aud !== expectedAud || payload.typ !== expectedTyp) {
        throw new TokenVerificationError("wrong_purpose", "Token has the wrong audience or type");
      }
      recordVerification("jwt", "accepted", key.slot, kid);
      return payload;
    } catch (error) {
      if (error instanceof TokenVerificationError) throw error;
      if (error instanceof jwt.TokenExpiredError) {
        expired = true;
        break;
      }
      // Try the next rotation candidate.
    }
  }

  if (expired) {
    throw new TokenVerificationError("expired", "Token expired");
  }

  // Rollout compatibility: access/refresh tokens minted before keys and
  // claims were separated are signed directly with the base secret and carry
  // only a `type` claim. Never apply this fallback to purpose-claimed tokens
  // or to server-time tokens.
  const legacyEligible =
    !hasPurposeClaims &&
    (purpose === "access" || purpose === "refresh") &&
    decoded.payload.type === purpose;

  if (legacyEligible) {
    for (const key of candidates) {
      try {
        const payload = jwt.verify(token, key.secret, {
          algorithms: ["HS256"],
          clockTolerance: CLOCK_TOLERANCE_SECONDS,
        }) as Record<string, unknown>;
        if (payload.type !== purpose) {
          throw new TokenVerificationError("wrong_purpose", "Token has the wrong audience or type");
        }
        recordVerification("jwt", "accepted", key.slot, kid);
        return {
          ...payload,
          aud: expectedAud,
          typ: expectedTyp,
        };
      } catch (error) {
        if (error instanceof TokenVerificationError) throw error;
        if (error instanceof jwt.TokenExpiredError) {
          throw new TokenVerificationError("expired", "Token expired");
        }
      }
    }
  }

  if (hasPurposeClaims) {
    // The signature may have matched a derived key while aud/typ was wrong.
    // Distinguish that from a broken signature where possible.
    const lookedLikePurposeToken =
      typeof decoded.payload.aud === "string" || typeof decoded.payload.typ === "string";
    if (lookedLikePurposeToken) {
      throw new TokenVerificationError("wrong_purpose", "Token has the wrong audience or type");
    }
  }

  recordVerification("jwt", "bad_signature", "none", kid);
  throw new TokenVerificationError("bad_signature", "Invalid JWT signature");
}

export interface TokenKeyReadiness {
  purpose: TokenPurpose;
  kid: string | null;
  previousKid: string | null;
  state: "stable" | "rotating" | "previous_expired";
}

/**
 * Derived purpose keys follow the JWT keyring: a rotation overlap on
 * JWT_SECRET applies to every token purpose at once. This snapshot is logged
 * at boot so operators can see the effective kid per purpose.
 */
export function tokenKeyReadiness(now: Date = new Date()): TokenKeyReadiness[] {
  const keyring = getKeyring("jwt");
  const kid = keyring?.current.kid ?? null;
  const previous = keyring?.previous;
  const previousLive = !!previous?.expiresAt && previous.expiresAt.getTime() > now.getTime();
  const state: TokenKeyReadiness["state"] = !previous
    ? "stable"
    : previousLive
      ? "rotating"
      : "previous_expired";
  return TOKEN_PURPOSES.map((purpose) => ({
    purpose,
    kid: kid ? derivePurposeKeyId(keyring!.current.secret, purpose, kid) : null,
    previousKid: previous && previousLive ? derivePurposeKeyId(previous.secret, purpose, previous.kid) : null,
    state,
  }));
}

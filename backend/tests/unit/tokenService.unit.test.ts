/**
 * #1966 — Purpose-scoped JWT signing keys, audiences, typ headers, and algorithm pinning.
 */
import { afterEach, beforeEach, describe, expect, it } from "@jest/globals";
import { generateKeyPairSync } from "crypto";
import jwt from "jsonwebtoken";
import {
  deriveSubkeySecret,
  checkRotationReadiness,
  SecretConfigError,
} from "../../src/config/secretKeyring";
import { assertSecretRotationReadiness } from "../../src/config/validate";
import {
  signToken,
  verifyToken,
  TOKEN_ISSUER,
  TOKEN_PURPOSE_POLICY,
  TokenVerificationError,
} from "../../src/services/tokenService";
import { issueSignedServerTime, verifySignedServerTime } from "../../src/services/serverTimeService";

const MASTER_CURRENT = "m".repeat(40);
const MASTER_PREVIOUS = "n".repeat(40);
const ST_CURRENT = "s".repeat(40);
const ST_PREVIOUS = "t".repeat(40);
const ACCESS_CURRENT = "a".repeat(40);
const ACCESS_PREVIOUS = "b".repeat(40);
const REFRESH_CURRENT = "r".repeat(40);

const JWT_ENV_PREFIXES = [
  "JWT_SECRET",
  "JWT_ACCESS_SECRET",
  "JWT_REFRESH_SECRET",
  "JWT_SERVER_TIME_SECRET",
  "JWT_CLOCK_TOLERANCE_SECONDS",
];

function clearAllJwtEnv(): void {
  for (const key of Object.keys(process.env)) {
    if (JWT_ENV_PREFIXES.some((p) => key === p || key.startsWith(`${p}_`))) {
      delete process.env[key];
    }
  }
}

function futureIso(msFromNow = 24 * 60 * 60 * 1000): string {
  return new Date(Date.now() + msFromNow).toISOString();
}

describe("tokenService (#1966 purpose separation & algorithm pinning)", () => {
  const ORIGINAL_ENV = { ...process.env };

  beforeEach(() => {
    clearAllJwtEnv();
    process.env.JWT_SECRET = MASTER_CURRENT;
  });

  afterEach(() => {
    clearAllJwtEnv();
    Object.assign(process.env, ORIGINAL_ENV);
  });

  it("derives distinct HKDF subkeys per purpose from JWT_SECRET", () => {
    const accessKey = deriveSubkeySecret(MASTER_CURRENT, "jwt_access");
    const refreshKey = deriveSubkeySecret(MASTER_CURRENT, "jwt_refresh");
    const serverTimeKey = deriveSubkeySecret(MASTER_CURRENT, "jwt_server_time");

    expect(accessKey).not.toBe(MASTER_CURRENT);
    expect(accessKey).not.toBe(refreshKey);
    expect(accessKey).not.toBe(serverTimeKey);
    expect(refreshKey).not.toBe(serverTimeKey);
  });

  it("stamps mandatory iss, aud, and header typ on every minted token", () => {
    for (const purpose of ["access", "refresh", "server-time"] as const) {
      const token = signToken(purpose, { sub: "u1" }, { expiresIn: "5m" });
      const decoded = jwt.decode(token, { complete: true }) as {
        header: { alg?: string; typ?: string; kid?: string };
        payload: { aud?: string; iss?: string; sub?: string };
      };
      expect(decoded.header.alg).toBe("HS256");
      expect(decoded.header.typ).toBe(TOKEN_PURPOSE_POLICY[purpose].typ);
      expect(typeof decoded.header.kid).toBe("string");
      expect(decoded.payload.aud).toBe(TOKEN_PURPOSE_POLICY[purpose].audience);
      expect(decoded.payload.iss).toBe(TOKEN_ISSUER);
    }
  });

  it("rejects a server-time token as an access token and as a refresh token", () => {
    const { token: serverTimeToken } = issueSignedServerTime(Date.now());

    expect(() => verifyToken("access", serverTimeToken)).toThrow(TokenVerificationError);
    expect(() => verifyToken("refresh", serverTimeToken, { allowLegacy: true })).toThrow(TokenVerificationError);

    try {
      verifyToken("access", serverTimeToken);
    } catch (err) {
      expect((err as TokenVerificationError).reason).toBe("wrong_purpose");
    }
  });

  it("rejects an access token as a server-time token and as a refresh token", () => {
    const accessToken = signToken("access", { sub: "u1", wallet: "G", type: "access", jti: "j1" }, { expiresIn: "5m" });

    expect(verifySignedServerTime(accessToken)).toEqual({ ok: false, reason: "bad_signature" });
    expect(() => verifyToken("server-time", accessToken)).toThrow(TokenVerificationError);
    expect(() => verifyToken("refresh", accessToken, { allowLegacy: true })).toThrow(TokenVerificationError);
  });

  it("rejects a refresh token as an access token and as a server-time token", () => {
    const refreshToken = signToken("refresh", { sub: "u1", wallet: "G", type: "refresh", jti: "j1" }, { expiresIn: "5m" });

    expect(() => verifyToken("access", refreshToken)).toThrow(TokenVerificationError);
    expect(verifySignedServerTime(refreshToken)).toEqual({ ok: false, reason: "bad_signature" });
  });

  it("rejects alg: none tokens across all purposes", () => {
    const unsignedServerTime = jwt.sign(
      { serverTimeMs: Date.now(), aud: "server-time", iss: TOKEN_ISSUER },
      "",
      { algorithm: "none", header: { alg: "none", typ: "server-time+jwt" } },
    );
    const unsignedAccess = jwt.sign(
      { sub: "u1", type: "access", aud: "access", iss: TOKEN_ISSUER },
      "",
      { algorithm: "none", header: { alg: "none", typ: "access+jwt" } },
    );
    const unsignedRefresh = jwt.sign(
      { sub: "u1", type: "refresh" },
      "",
      { algorithm: "none" },
    );

    expect(verifySignedServerTime(unsignedServerTime)).toEqual({ ok: false, reason: "bad_signature" });
    expect(() => verifyToken("access", unsignedAccess)).toThrow(TokenVerificationError);
    expect(() => verifyToken("refresh", unsignedRefresh, { allowLegacy: true })).toThrow(TokenVerificationError);
  });

  it("rejects a token with wrong aud or wrong typ even when signed with the right purpose key", () => {
    const accessKey = deriveSubkeySecret(MASTER_CURRENT, "jwt_access");

    const wrongAud = jwt.sign({ sub: "u1" }, accessKey, {
      algorithm: "HS256",
      audience: "server-time",
      issuer: TOKEN_ISSUER,
      header: { alg: "HS256", typ: "access+jwt" },
    });
    const wrongTyp = jwt.sign({ sub: "u1" }, accessKey, {
      algorithm: "HS256",
      audience: "access",
      issuer: TOKEN_ISSUER,
      header: { alg: "HS256", typ: "server-time+jwt" },
    });

    expect(() => verifyToken("access", wrongAud)).toThrow(TokenVerificationError);
    expect(() => verifyToken("access", wrongTyp)).toThrow(TokenVerificationError);
  });

  it("supports independent dedicated keyrings and rotation overlap per purpose", () => {
    process.env.JWT_SERVER_TIME_SECRET = ST_CURRENT;
    process.env.JWT_SERVER_TIME_SECRET_KID = "st-2";
    process.env.JWT_ACCESS_SECRET = ACCESS_CURRENT;
    process.env.JWT_ACCESS_SECRET_KID = "ac-2";

    const { token: stOld } = issueSignedServerTime(1700000000000);
    const acOld = signToken("access", { sub: "u1", type: "access" }, { expiresIn: "5m" });

    // Rotate ONLY server-time key; access key remains unchanged.
    process.env.JWT_SERVER_TIME_SECRET = "u".repeat(40);
    process.env.JWT_SERVER_TIME_SECRET_KID = "st-3";
    process.env.JWT_SERVER_TIME_SECRET_PREVIOUS = ST_CURRENT;
    process.env.JWT_SERVER_TIME_SECRET_PREVIOUS_KID = "st-2";
    process.env.JWT_SERVER_TIME_SECRET_PREVIOUS_EXPIRES_AT = futureIso();

    expect(verifySignedServerTime(stOld)).toEqual({ ok: true, serverTimeMs: 1700000000000 });
    expect(verifyToken<{ sub: string }>("access", acOld).sub).toBe("u1");

    // Rotate ONLY access key; server-time overlap is unaffected.
    process.env.JWT_ACCESS_SECRET = "v".repeat(40);
    process.env.JWT_ACCESS_SECRET_KID = "ac-3";
    process.env.JWT_ACCESS_SECRET_PREVIOUS = ACCESS_CURRENT;
    process.env.JWT_ACCESS_SECRET_PREVIOUS_KID = "ac-2";
    process.env.JWT_ACCESS_SECRET_PREVIOUS_EXPIRES_AT = futureIso();

    expect(verifyToken<{ sub: string }>("access", acOld).sub).toBe("u1");
    expect(verifySignedServerTime(stOld)).toEqual({ ok: true, serverTimeMs: 1700000000000 });
  });

  it("supports rotation overlap for HKDF-derived keys when rotating JWT_SECRET", () => {
    const accessToken = signToken("access", { sub: "u1", type: "access" }, { expiresIn: "5m" });
    const { token: stToken } = issueSignedServerTime(1700000001000);

    process.env.JWT_SECRET = MASTER_PREVIOUS;
    process.env.JWT_SECRET_PREVIOUS = MASTER_CURRENT;
    process.env.JWT_SECRET_PREVIOUS_EXPIRES_AT = futureIso();

    expect(verifyToken<{ sub: string }>("access", accessToken).sub).toBe("u1");
    expect(verifySignedServerTime(stToken)).toEqual({ ok: true, serverTimeMs: 1700000001000 });
  });

  it("accepts pre-deploy legacy refresh tokens during rollout compatibility window, but rejects legacy non-refresh tokens", () => {
    const legacyRefresh = jwt.sign(
      { sub: "u1", wallet: "G", type: "refresh", jti: "j-legacy" },
      MASTER_CURRENT,
      { algorithm: "HS256", expiresIn: "1h" },
    );
    const legacyAccess = jwt.sign(
      { sub: "u1", wallet: "G", type: "access", jti: "j-legacy-access" },
      MASTER_CURRENT,
      { algorithm: "HS256", expiresIn: "1h" },
    );
    const legacyServerTime = jwt.sign(
      { serverTimeMs: Date.now() },
      MASTER_CURRENT,
      { algorithm: "HS256", expiresIn: "5m" },
    );

    expect(verifyToken<{ sub: string }>("refresh", legacyRefresh, { allowLegacy: true }).sub).toBe("u1");
    expect(() => verifyToken("refresh", legacyAccess, { allowLegacy: true })).toThrow(TokenVerificationError);
    expect(() => verifyToken("refresh", legacyServerTime, { allowLegacy: true })).toThrow(TokenVerificationError);
    expect(() => verifyToken("refresh", legacyRefresh, { allowLegacy: false })).toThrow(TokenVerificationError);
  });

  it("applies shared clockTolerance consistently across purposes", () => {
    process.env.JWT_CLOCK_TOLERANCE_SECONDS = "10";
    const pastExp = Math.floor(Date.now() / 1000) - 3; // expired 3s ago, within 10s tolerance
    const accessKey = deriveSubkeySecret(MASTER_CURRENT, "jwt_access");
    const stKey = deriveSubkeySecret(MASTER_CURRENT, "jwt_server_time");

    const accessToken = jwt.sign({ sub: "u1", exp: pastExp }, accessKey, {
      algorithm: "HS256",
      audience: "access",
      issuer: TOKEN_ISSUER,
      header: { alg: "HS256", typ: "access+jwt" },
    });
    const stToken = jwt.sign({ serverTimeMs: 12345, exp: pastExp }, stKey, {
      algorithm: "HS256",
      audience: "server-time",
      issuer: TOKEN_ISSUER,
      header: { alg: "HS256", typ: "server-time+jwt" },
    });

    expect(verifyToken<{ sub: string }>("access", accessToken).sub).toBe("u1");
    expect(verifySignedServerTime(stToken)).toEqual({ ok: true, serverTimeMs: 12345 });

    // Outside tolerance -> rejected as expired
    expect(() => verifyToken("access", accessToken, { clockTolerance: 0 })).toThrow(TokenVerificationError);
  });

  it("signs push-vapid tokens with pinned ES256 and caller-supplied audience", () => {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const privPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();

    const token = signToken(
      "push-vapid",
      { sub: "mailto:ops@inversearena.com" },
      { audience: "https://fcm.googleapis.com", privateKey: privPem, expiresIn: "12h" },
    );

    const decoded = jwt.verify(token, pubPem, { algorithms: ["ES256"] }) as { aud: string; sub: string };
    expect(decoded.aud).toBe("https://fcm.googleapis.com");
    expect(decoded.sub).toBe("mailto:ops@inversearena.com");
  });

  it("covers all new purpose keys in secret rotation readiness checks (#1456)", () => {
    const now = new Date("2026-06-01T00:00:00Z");
    const reports = assertSecretRotationReadiness(
      {
        JWT_SECRET: MASTER_CURRENT,
        JWT_ACCESS_SECRET: ACCESS_CURRENT,
        JWT_REFRESH_SECRET: REFRESH_CURRENT,
        JWT_SERVER_TIME_SECRET: ST_CURRENT,
        JWT_SERVER_TIME_SECRET_PREVIOUS: ST_PREVIOUS,
        JWT_SERVER_TIME_SECRET_PREVIOUS_EXPIRES_AT: new Date(now.getTime() + 3600_000).toISOString(),
      },
      now,
    );

    expect(reports.map((r) => [r.purpose, r.state])).toEqual([
      ["jwt", "stable"],
      ["jwt_access", "stable"],
      ["jwt_refresh", "stable"],
      ["jwt_server_time", "rotating"],
      ["webhook", "stable"],
    ]);

    // Misconfigured dedicated server-time key fails readiness check
    expect(() =>
      assertSecretRotationReadiness(
        { JWT_SECRET: MASTER_CURRENT, JWT_SERVER_TIME_SECRET: "too-short" },
        now,
      ),
    ).toThrow(/JWT_SERVER_TIME_SECRET must be at least 32/);

    expect(checkRotationReadiness("jwt_access", { JWT_ACCESS_SECRET_PREVIOUS: ACCESS_PREVIOUS }, now).errors[0]).toContain(
      "JWT_ACCESS_SECRET_PREVIOUS is set",
    );

    clearAllJwtEnv();
    expect(() => issueSignedServerTime()).toThrow(SecretConfigError);
  });
});

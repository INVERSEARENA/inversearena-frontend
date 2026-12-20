/**
 * #1966 — purpose-bound token keys, audiences and algorithm pinning.
 */
import { afterEach, beforeEach, describe, expect, it } from "@jest/globals";
import jwt from "jsonwebtoken";
import { AuthService } from "../../src/services/authService";
import type { SessionStore } from "../../src/cache/sessionStore";
import { issueSignedServerTime, verifySignedServerTime } from "../../src/services/serverTimeService";
import { signToken, verifyToken, TokenVerificationError } from "../../src/config/tokenSigning";

const CURRENT = "a".repeat(40);
const PREVIOUS = "b".repeat(40);
const ROGUE = "c".repeat(40);

function clearJwtEnv() {
  for (const key of Object.keys(process.env)) if (key.startsWith("JWT_SECRET")) delete process.env[key];
}

const sessions = { isActive: async () => true } as unknown as SessionStore;
const service = new AuthService(sessions);
const accessClaims = { sub: "u1", wallet: "G", type: "access", jti: "j1" };
const future = () => new Date(Date.now() + 3600 * 1000).toISOString();

describe("purpose-bound tokens (#1966)", () => {
  beforeEach(() => {
    clearJwtEnv();
    process.env.JWT_SECRET = CURRENT;
  });
  afterEach(() => {
    clearJwtEnv();
  });

  it("sends mandatory aud/typ claims for each purpose", () => {
    const access = verifyToken("access", signToken("access", accessClaims, { expiresIn: 60 }));
    expect(access.aud).toBe("inversearena:access");
    expect(access.typ).toBe("inversearena-access+jwt");

    const serverTime = verifyToken("server-time", issueSignedServerTime().token);
    expect(serverTime.aud).toBe("server-time");
  });

  it("rejects a server-time token as an access token and vice versa", async () => {
    const serverTimeToken = issueSignedServerTime().token;
    await expect(service.verifyAccessToken(serverTimeToken)).rejects.toMatchObject({ status: 401 });
    expect(verifySignedServerTime(signToken("access", accessClaims, { expiresIn: 60 }))).toMatchObject({
      ok: false,
      reason: "wrong_purpose",
    });
    expect(() => verifyToken("server-time", signToken("refresh", { ...accessClaims, type: "refresh" }))).toThrow(
      TokenVerificationError,
    );
  });

  it("rejects alg:none tokens even with a known kid", () => {
    const unsigned = jwt.sign(accessClaims, "", { algorithm: "none" });
    expect(() => verifyToken("access", unsigned)).toThrow(TokenVerificationError);
  });

  it("uses distinct keys per purpose even when claims are copied", () => {
    const accessToken = signToken("access", accessClaims, { expiresIn: 60 });
    expect(() => verifyToken("refresh", accessToken)).toThrow(TokenVerificationError);
  });

  it("keeps rotation overlap working per purpose", async () => {
    process.env.JWT_SECRET = CURRENT;
    process.env.JWT_SECRET_PREVIOUS = PREVIOUS;
    process.env.JWT_SECRET_PREVIOUS_EXPIRES_AT = future();
    const accessToken = signToken("access", accessClaims, { expiresIn: 60 });
    const serverTimeToken = issueSignedServerTime().token;

    clearJwtEnv();
    process.env.JWT_SECRET = ROGUE;
    process.env.JWT_SECRET_PREVIOUS = CURRENT;
    process.env.JWT_SECRET_PREVIOUS_EXPIRES_AT = future();

    await expect(service.verifyAccessToken(accessToken)).resolves.toMatchObject({ sub: "u1" });
    expect(verifySignedServerTime(serverTimeToken).ok).toBe(true);
  });

  it("rejects an unknown or expired kid per purpose", () => {
    process.env.JWT_SECRET = CURRENT;
    process.env.JWT_SECRET_KID = "k2";
    const token = signToken("access", accessClaims, { expiresIn: 60 });
    clearJwtEnv();
    process.env.JWT_SECRET = ROGUE;
    process.env.JWT_SECRET_KID = "k3";
    expect(() => verifyToken("access", token)).toThrow(/Unknown JWT key id/);
  });

  it("still accepts legacy raw-secret access/refresh tokens during rollout", async () => {
    const legacy = jwt.sign(accessClaims, CURRENT);
    await expect(service.verifyAccessToken(legacy)).resolves.toMatchObject({ sub: "u1" });
  });
});

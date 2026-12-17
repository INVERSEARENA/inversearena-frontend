import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { EMAIL_CATEGORIES, type EmailCategory } from "../notificationPreferencesService";

// Each use of the secret has its own prefix, so no output doubles as another.
const hmac = (secret: string, purpose: string, value: string): Buffer =>
  createHmac("sha256", secret).update(`${purpose}:${value}`).digest();

function equal(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Identifies an address in the suppression list without storing it. */
export function hashAddress(secret: string, address: string): string {
  return hmac(secret, "address", address).toString("hex");
}

/** A single-use verification token. Only its hash is stored. */
export function createVerificationToken(): { token: string; hash: string } {
  const token = randomBytes(32).toString("base64url");
  return { token, hash: hashVerificationToken(token) };
}

export function hashVerificationToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/**
 * Unsubscribe tokens are signed instead of stored and do not expire: the link
 * has to work for as long as someone may keep the email.
 */
export function createUnsubscribeToken(secret: string, userId: string, category: EmailCategory): string {
  const payload = `${category}.${userId}`;
  return `${payload}.${hmac(secret, "unsubscribe", payload).toString("base64url")}`;
}

export function parseUnsubscribeToken(
  secret: string,
  token: string,
): { userId: string; category: EmailCategory } | null {
  const [, category, userId, signature] = /^([a-z]+)\.([\w-]+)\.([\w-]+)$/.exec(token) ?? [];
  if (!category || !userId || !signature) return null;
  if (!equal(Buffer.from(signature, "base64url"), hmac(secret, "unsubscribe", `${category}.${userId}`))) {
    return null;
  }
  const known = EMAIL_CATEGORIES.find((name) => name === category);
  return known ? { userId, category: known } : null;
}

const WEBHOOK_TOLERANCE_SECONDS = 300;

/**
 * Check a Standard Webhooks signature, the scheme Resend (through Svix) uses:
 * an HMAC over `id.timestamp.body`. Several may be listed while a secret is
 * being rotated.
 */
export function verifyWebhook(
  secret: string,
  headers: { id: string | undefined; timestamp: string | undefined; signature: string | undefined },
  body: Buffer,
  nowMs = Date.now(),
): boolean {
  const { id, timestamp, signature } = headers;
  if (!id || !signature || !timestamp || !/^\d+$/.test(timestamp)) return false;
  if (Math.abs(nowMs / 1000 - Number(timestamp)) > WEBHOOK_TOLERANCE_SECONDS) return false;
  const expected = createHmac("sha256", Buffer.from(secret.replace(/^whsec_/, ""), "base64"))
    .update(`${id}.${timestamp}.`)
    .update(body)
    .digest();
  return signature
    .split(" ")
    .some((entry) => entry.startsWith("v1,") && equal(Buffer.from(entry.slice(3), "base64"), expected));
}

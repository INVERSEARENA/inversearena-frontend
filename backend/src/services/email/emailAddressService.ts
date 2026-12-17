import type { PrismaClient } from "@prisma/client";
import { apiError } from "../../utils/apiError";
import {
  NotificationPreferencesService,
  normalizeEmail,
  type EmailCategory,
  type EmailLocale,
} from "../notificationPreferencesService";
import { EmailProviderError, type EmailConfig } from "./emailProvider";
import { renderVerification } from "./emailTemplates";
import {
  createVerificationToken,
  hashAddress,
  hashVerificationToken,
  parseUnsubscribeToken,
} from "./emailTokens";

const VERIFICATION_VALID_HOURS = 24;

export type SuppressionReason = "bounce" | "complaint";

/** Returns how many seconds to wait, or null if the request is allowed. */
export type VerificationLimiter = (keys: string[]) => Promise<number | null>;

/** Adding, verifying, unsubscribing and blocking email addresses (#1896). */
export class EmailAddressService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly config: EmailConfig,
    private readonly deps: {
      /** Queue the verification email; {@link sendVerification} sends it. */
      enqueueVerification: (userId: string) => Promise<void>;
      limit: VerificationLimiter;
      now?: () => Date;
    },
  ) {}

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  /**
   * Set a user's address and send it a verification link. Also used to resend
   * the link. Limited per user and per address, so nobody can flood a mailbox
   * by asking from many wallets.
   */
  async requestVerification(
    userId: string,
    input: { email: string; locale?: EmailLocale | undefined },
  ): Promise<{ status: "verified" | "pending"; retryAfterSeconds?: number }> {
    const email = normalizeEmail(input.email);
    const prefs = new NotificationPreferencesService(this.prisma);
    const current = await prefs.getPreferences(userId);
    const suppressed = await this.isSuppressed(email);
    if (current.email === email && current.emailVerified && !suppressed) {
      if (input.locale) await prefs.updatePreferences(userId, { emailLocale: input.locale });
      return { status: "verified" };
    }

    const wait = await this.deps.limit([`user:${userId}`, `address:${this.hash(email)}`]);
    if (wait !== null) return { status: "pending", retryAfterSeconds: wait };
    if (suppressed) {
      throw apiError(
        409,
        "EMAIL_UNDELIVERABLE",
        "This address rejected earlier messages. Use a different one.",
      );
    }
    await prefs.updatePreferences(userId, {
      email,
      ...(input.locale ? { emailLocale: input.locale } : {}),
    });
    await this.deps.enqueueVerification(userId);
    return { status: "pending" };
  }

  /**
   * Send the verification link for the user's current address. The token is
   * made here and not when the job is queued, so it is never in Redis.
   */
  async sendVerification(userId: string): Promise<void> {
    const prefs = await this.prisma.notificationPreference.findUnique({
      where: { userId },
      include: { user: { select: { walletAddress: true } } },
    });
    if (!prefs?.email || prefs.emailVerifiedAt || (await this.isSuppressed(prefs.email))) return;

    const { token, hash } = createVerificationToken();
    const stored = await this.prisma.notificationPreference.updateMany({
      where: { userId, email: prefs.email, emailVerifiedAt: null },
      data: {
        emailVerificationHash: hash,
        emailVerificationExpires: new Date(
          this.now().getTime() + VERIFICATION_VALID_HOURS * 3_600_000,
        ),
      },
    });
    if (stored.count === 0) return; // Changed or verified in the meantime.

    try {
      await this.config.provider.send({
        to: prefs.email,
        ...renderVerification(prefs.emailLocale === "es" ? "es" : "en", {
          walletAddress: prefs.user.walletAddress,
          url: `${this.config.linkOrigin}/api/email/verify/${token}`,
          validHours: VERIFICATION_VALID_HOURS,
        }),
        idempotencyKey: hash,
      });
    } catch (error) {
      if (!(error instanceof EmailProviderError) || error.kind === "temporary") throw error;
      if (error.kind === "recipient") await this.suppress(prefs.email, "bounce");
    }
  }

  /**
   * Confirm the address a token was sent to and turn its notifications on.
   * With `userId`, only that user's token is accepted. False if the token is
   * unknown, used or expired.
   */
  async verify(token: string, userId?: string): Promise<boolean> {
    const now = this.now();
    const result = await this.prisma.notificationPreference.updateMany({
      where: {
        emailVerificationHash: hashVerificationToken(token),
        emailVerificationExpires: { gt: now },
        ...(userId !== undefined ? { userId } : {}),
      },
      data: {
        emailVerifiedAt: now,
        emailVerificationHash: null,
        emailVerificationExpires: null,
        emailEnabled: true,
      },
    });
    return result.count > 0;
  }

  /** The category an unsubscribe token is for, or null if it is not genuine. */
  unsubscribeCategory(token: string): EmailCategory | null {
    return parseUnsubscribeToken(this.config.tokenSecret, token)?.category ?? null;
  }

  /** Stop one category of email. Other channels and categories are unaffected. */
  async unsubscribe(token: string): Promise<EmailCategory | null> {
    const parsed = parseUnsubscribeToken(this.config.tokenSecret, token);
    if (!parsed) return null;
    const { userId, category } = parsed;
    await this.prisma.notificationPreference.updateMany({
      where: { userId, NOT: { emailOptOuts: { has: category } } },
      data: { emailOptOuts: { push: category } },
    });
    return category;
  }

  /** Mark an address undeliverable, for every user who has it. */
  async suppress(address: string, reason: SuppressionReason): Promise<void> {
    const addressHash = this.hash(normalizeEmail(address));
    await this.prisma.emailSuppression.upsert({
      where: { addressHash },
      create: { addressHash, reason },
      // A complaint outranks a bounce.
      update: reason === "complaint" ? { reason } : {},
    });
  }

  async isSuppressed(address: string): Promise<boolean> {
    const found = await this.prisma.emailSuppression.findUnique({
      where: { addressHash: this.hash(normalizeEmail(address)) },
      select: { addressHash: true },
    });
    return found !== null;
  }

  private hash(address: string): string {
    return hashAddress(this.config.tokenSecret, address);
  }
}

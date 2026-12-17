import { createHash } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import type {
  NotificationChannel,
  NotificationDeliveryStore,
  NotificationSendResult,
} from "../notificationChannels";
import type { EmailLocale } from "../notificationPreferencesService";
import type { EmailAddressService } from "./emailAddressService";
import { EmailProviderError, type EmailConfig } from "./emailProvider";
import { CATEGORY_BY_KIND, renderNotification, type EmailNotification } from "./emailTemplates";
import { createUnsubscribeToken } from "./emailTokens";

export interface EmailSubscription {
  userId: string;
  address: string;
  locale: EmailLocale;
  verified: boolean;
}

export interface EmailChannelMessage {
  notification: EmailNotification;
  dedupeKey: string;
}

/** One id per (user, notification), for the provider and the queue. */
export function emailIdempotencyKey(userId: string, dedupeKey: string): string {
  return createHash("sha256").update(`${userId}|${dedupeKey}`).digest("hex");
}

/** Email as a notification channel (#1896). */
export class EmailChannel implements NotificationChannel<EmailSubscription, EmailChannelMessage> {
  readonly name = "email";

  constructor(private readonly config: EmailConfig) {}

  validateSubscription(subscription: EmailSubscription): void {
    if (!subscription.verified) {
      throw new EmailProviderError("rejected", "Email address is not verified");
    }
  }

  async send(
    subscription: EmailSubscription,
    { notification, dedupeKey }: EmailChannelMessage,
  ): Promise<NotificationSendResult> {
    const token = createUnsubscribeToken(
      this.config.tokenSecret,
      subscription.userId,
      CATEGORY_BY_KIND[notification.kind],
    );
    const unsubscribeUrl = `${this.config.linkOrigin}/api/unsubscribe/${token}`;
    try {
      await this.config.provider.send({
        to: subscription.address,
        ...renderNotification(notification, subscription.locale, {
          webOrigin: this.config.webOrigin,
          unsubscribeUrl,
        }),
        // RFC 8058: mail clients unsubscribe with one POST to this URL.
        headers: {
          "List-Unsubscribe": `<${unsubscribeUrl}>`,
          "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
        },
        idempotencyKey: emailIdempotencyKey(subscription.userId, dedupeKey),
      });
      return "sent";
    } catch (error) {
      if (error instanceof EmailProviderError && error.kind === "recipient") return "expired";
      throw error;
    }
  }

  mapError(error: unknown): { retryable: boolean; message: string } {
    return {
      retryable: !(error instanceof EmailProviderError) || error.kind === "temporary",
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

/** A user's deliverable address: at most one, and only once verified. */
export class EmailSubscriptionStore implements NotificationDeliveryStore<EmailSubscription> {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly addresses: EmailAddressService,
  ) {}

  async list(userId: string): Promise<EmailSubscription[]> {
    const prefs = await this.prisma.notificationPreference.findUnique({ where: { userId } });
    if (!prefs?.email || !prefs.emailVerifiedAt) return [];
    if (await this.addresses.isSuppressed(prefs.email)) return [];
    return [
      {
        userId,
        address: prefs.email,
        locale: prefs.emailLocale === "es" ? "es" : "en",
        verified: true,
      },
    ];
  }

  async removeExpired(_userId: string, subscription: EmailSubscription): Promise<void> {
    await this.addresses.suppress(subscription.address, "bounce");
  }
}

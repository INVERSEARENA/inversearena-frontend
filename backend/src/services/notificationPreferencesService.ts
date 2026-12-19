/**
 * Notification Preferences Service (#1396)
 *
 * Manages user notification preferences and delivery ledger.
 * Ensures round and payout notices honor per-channel opt-in and deduplicate delivery.
 */

import { NotificationDeliveryStatus, type PrismaClient, type NotificationPreference } from "@prisma/client";
import { prisma as defaultPrisma } from "../db/prisma";

export type NotificationPreferenceType = "round" | "payout" | "elimination" | "rematch" | "digest";

/** What an unsubscribe link, or a user's settings, can turn off for email alone (#1896). */
export const EMAIL_CATEGORIES = ["round", "payout", "elimination", "digest"] as const;
export type EmailCategory = (typeof EMAIL_CATEGORIES)[number];

/** A rematch is a round invitation, so it follows the round preference (#1572). */
export function emailCategory(type: NotificationPreferenceType): EmailCategory {
  return type === "rematch" ? "round" : type;
}

export const EMAIL_LOCALES = ["en", "es"] as const;
export type EmailLocale = (typeof EMAIL_LOCALES)[number];

export function normalizeEmail(address: string): string {
  return address.trim().toLowerCase();
}

export interface NotificationPreferences {
  userId: string;
  emailEnabled: boolean;
  pushEnabled: boolean;
  inAppEnabled: boolean;
  roundNotifications: boolean;
  payoutNotifications: boolean;
  eliminationNotifications: boolean;
  digestNotifications?: boolean;
  email?: string;
  /** Set by the verification link only. Unverified addresses are never mailed. */
  emailVerified?: boolean;
  emailLocale?: EmailLocale;
  emailOptOuts?: EmailCategory[];
  pushToken?: string;
}

function toPreferences(prefs: NotificationPreference): NotificationPreferences {
  return {
    userId: prefs.userId,
    emailEnabled: prefs.emailEnabled,
    pushEnabled: prefs.pushEnabled,
    inAppEnabled: prefs.inAppEnabled,
    roundNotifications: prefs.roundNotifications,
    payoutNotifications: prefs.payoutNotifications,
    eliminationNotifications: prefs.eliminationNotifications,
    digestNotifications: prefs.digestNotifications ?? true,
    emailVerified: prefs.emailVerifiedAt != null,
    emailLocale: prefs.emailLocale === "es" ? "es" : "en",
    emailOptOuts: (prefs.emailOptOuts ?? []) as EmailCategory[],
    ...(prefs.email != null ? { email: prefs.email } : {}),
    ...(prefs.pushToken != null ? { pushToken: prefs.pushToken } : {}),
  };
}

export interface DeliveryRecord {
  id: string;
  userId: string;
  type: NotificationPreferenceType;
  channel: "email" | "push" | "in_app";
  status: NotificationDeliveryStatus;
  dedupeKey: string;
  createdAt: Date;
  sentAt?: Date;
  error?: string;
}

export class NotificationPreferencesService {
  constructor(private prisma: PrismaClient = defaultPrisma) {}

  /**
   * Get user's notification preferences.
   */
  async getPreferences(userId: string): Promise<NotificationPreferences> {
    const prefs = await this.prisma.notificationPreference.findUnique({
      where: { userId },
    });

    if (!prefs) {
      // Return default preferences
      return {
        userId,
        emailEnabled: false,
        pushEnabled: false,
        inAppEnabled: true,
        roundNotifications: true,
        payoutNotifications: true,
        eliminationNotifications: true,
        digestNotifications: true,
        emailVerified: false,
        emailLocale: "en",
        emailOptOuts: [],
      };
    }

    return toPreferences(prefs);
  }

  /**
   * Update user's notification preferences. A different `email` starts out
   * unverified; `emailVerified` cannot be set here.
   */
  async updatePreferences(
    userId: string,
    updates: { [K in keyof NotificationPreferences]?: NotificationPreferences[K] | undefined },
  ): Promise<NotificationPreferences> {
    const email = updates.email === undefined ? undefined : normalizeEmail(updates.email);
    if (email !== undefined) {
      // One statement, so the new address is never stored as verified.
      await this.prisma.notificationPreference.updateMany({
        where: { userId, email: { not: email } },
        data: {
          email,
          emailVerifiedAt: null,
          emailVerificationHash: null,
          emailVerificationExpires: null,
        },
      });
    }
    const prefs = await this.prisma.notificationPreference.upsert({
      where: { userId },
      create: {
        userId,
        emailEnabled: updates.emailEnabled ?? false,
        pushEnabled: updates.pushEnabled ?? false,
        inAppEnabled: updates.inAppEnabled ?? true,
        roundNotifications: updates.roundNotifications ?? true,
        payoutNotifications: updates.payoutNotifications ?? true,
        eliminationNotifications: updates.eliminationNotifications ?? true,
        digestNotifications: updates.digestNotifications ?? true,
        ...(email !== undefined ? { email } : {}),
        ...(updates.emailLocale !== undefined ? { emailLocale: updates.emailLocale } : {}),
        ...(updates.emailOptOuts !== undefined ? { emailOptOuts: [...new Set(updates.emailOptOuts)] } : {}),
        ...(updates.pushToken !== undefined ? { pushToken: updates.pushToken } : {}),
      },
      update: {
        ...(updates.emailEnabled !== undefined && { emailEnabled: updates.emailEnabled }),
        ...(updates.pushEnabled !== undefined && { pushEnabled: updates.pushEnabled }),
        ...(updates.inAppEnabled !== undefined && { inAppEnabled: updates.inAppEnabled }),
        ...(updates.roundNotifications !== undefined && { roundNotifications: updates.roundNotifications }),
        ...(updates.payoutNotifications !== undefined && { payoutNotifications: updates.payoutNotifications }),
        ...(updates.eliminationNotifications !== undefined && { eliminationNotifications: updates.eliminationNotifications }),
        ...(updates.digestNotifications !== undefined && { digestNotifications: updates.digestNotifications }),
        ...(email !== undefined ? { email } : {}),
        ...(updates.emailLocale !== undefined ? { emailLocale: updates.emailLocale } : {}),
        ...(updates.emailOptOuts !== undefined ? { emailOptOuts: [...new Set(updates.emailOptOuts)] } : {}),
        ...(updates.pushToken !== undefined ? { pushToken: updates.pushToken } : {}),
      },
    });

    return toPreferences(prefs);
  }

  /**
   * Check if a notification should be sent based on user preferences.
   */
  async shouldNotify(
    userId: string,
    type: NotificationPreferenceType,
    channel: "email" | "push" | "in_app",
  ): Promise<boolean> {
    const prefs = await this.getPreferences(userId);

    // Check channel enabled
    if (channel === "email") {
      if (!prefs.emailEnabled || !prefs.emailVerified) return false;
      if (prefs.emailOptOuts?.includes(emailCategory(type))) return false;
    }
    if (channel === "push" && !prefs.pushEnabled) return false;
    if (channel === "in_app" && !prefs.inAppEnabled) return false;

    // Check notification type enabled
    if (type === "round" && !prefs.roundNotifications) return false;
    if (type === "payout" && !prefs.payoutNotifications) return false;
    if (type === "elimination" && !prefs.eliminationNotifications) return false;
    if (type === "digest" && prefs.digestNotifications === false) return false;
    // A rematch is a fresh round invitation (#1572); it honours the same
    // round-notification opt-in rather than introducing a new preference.
    if (type === "rematch" && !prefs.roundNotifications) return false;

    return true;
  }

  /**
   * True when a delivery for this dedupe key already reached the user on
   * this channel (#1571). Used by the push scheduler to fan out at most
   * once per (user, arena, round, type).
   */
  async hasDelivered(
    userId: string,
    dedupeKey: string,
    channel: "email" | "push" | "in_app",
  ): Promise<boolean> {
    const existing = await this.prisma.notificationDelivery.findFirst({
      where: {
        userId,
        dedupeKey,
        channel,
        status: { in: [NotificationDeliveryStatus.sent, NotificationDeliveryStatus.delivered] },
      },
      select: { id: true },
    });
    return existing !== null;
  }

  /**
   * Record a notification delivery attempt.
   * Returns the delivery record ID for tracking.
   */
  async recordDelivery(
    userId: string,
    type: NotificationPreferenceType,
    channel: "email" | "push" | "in_app",
    dedupeKey: string,
  ): Promise<string> {
    // Check for duplicate delivery
    const existing = await this.prisma.notificationDelivery.findFirst({
      where: {
        userId,
        dedupeKey,
        channel,
        status: { in: Object.values(NotificationDeliveryStatus) },
      },
      orderBy: { createdAt: "desc" },
    });

    if (existing) {
      if (existing.status === NotificationDeliveryStatus.failed) {
        await this.prisma.notificationDelivery.update({
          where: { id: existing.id },
          data: { status: NotificationDeliveryStatus.pending, error: null, sentAt: null },
        });
      }
      return existing.id;
    }

    // Create new delivery record
    const delivery = await this.prisma.notificationDelivery.create({
      data: {
        userId,
        type,
        channel,
        dedupeKey,
        status: NotificationDeliveryStatus.pending,
      },
    });

    return delivery.id;
  }

  /**
   * Mark a delivery as sent.
   */
  async markSent(deliveryId: string): Promise<void> {
    await this.prisma.notificationDelivery.update({
      where: { id: deliveryId },
      data: {
        status: NotificationDeliveryStatus.sent,
        sentAt: new Date(),
      },
    });
  }

  /**
   * Mark a delivery as failed.
   */
  async markFailed(deliveryId: string, error: string): Promise<void> {
    await this.prisma.notificationDelivery.update({
      where: { id: deliveryId },
      data: {
        status: NotificationDeliveryStatus.failed,
        error,
      },
    });
  }

  /** Close a delivery that was still being retried when its attempts ran out. */
  async failPending(
    userId: string,
    dedupeKey: string,
    channel: "email" | "push" | "in_app",
    error: string,
  ): Promise<void> {
    await this.prisma.notificationDelivery.updateMany({
      where: { userId, dedupeKey, channel, status: NotificationDeliveryStatus.pending },
      data: { status: NotificationDeliveryStatus.failed, error },
    });
  }

  /**
   * Get delivery history for a user.
   */
  async getDeliveryHistory(
    userId: string,
    options: { limit?: number; offset?: number } = {},
  ): Promise<DeliveryRecord[]> {
    const { limit = 50, offset = 0 } = options;

    const deliveries = await this.prisma.notificationDelivery.findMany({
      where: { userId },
      orderBy: { createdAt: "desc" },
      take: limit,
      skip: offset,
    });

    return deliveries.map((d) => ({
      id: d.id,
      userId: d.userId,
      type: d.type as NotificationPreferenceType,
      channel: d.channel as "email" | "push" | "in_app",
      status: d.status,
      dedupeKey: d.dedupeKey,
      createdAt: d.createdAt,
      ...(d.sentAt != null ? { sentAt: d.sentAt } : {}),
      ...(d.error != null ? { error: d.error } : {}),
    }));
  }

  /**
   * Get in-app notification inbox for a user (#1513).
   * Returns notifications with acknowledgement/read status.
   */
  async getInboxNotifications(
    userId: string,
    options: { limit?: number; offset?: number; unreadOnly?: boolean } = {},
  ): Promise<any> {
    const { limit = 20, offset = 0, unreadOnly = false } = options;

    const where: any = {
      userId,
      channel: "in_app",
    };

    if (unreadOnly) {
      where.status = { not: NotificationDeliveryStatus.delivered };
    }

    const notifications = await this.prisma.notificationDelivery.findMany({
      where,
      orderBy: { createdAt: "desc" },
      take: limit,
      skip: offset,
    });

    const total = await this.prisma.notificationDelivery.count({
      where: {
        userId,
        channel: "in_app",
        ...(unreadOnly && { status: { not: NotificationDeliveryStatus.delivered } }),
      },
    });

    return {
      items: notifications.map((n) => ({
        id: n.id,
        type: n.type,
        message: `${n.type.charAt(0).toUpperCase() + n.type.slice(1)} notification`,
        isRead: n.status === NotificationDeliveryStatus.delivered,
        createdAt: n.createdAt.toISOString(),
      })),
      total,
      limit,
      offset,
      hasMore: offset + limit < total,
    };
  }

  /**
   * Acknowledge (mark as read) a notification in the inbox (#1513).
   */
  async acknowledgeNotification(userId: string, notificationId: string): Promise<boolean> {
    const notification = await this.prisma.notificationDelivery.findUnique({
      where: { id: notificationId },
    });

    if (!notification || notification.userId !== userId) {
      return false;
    }

    await this.prisma.notificationDelivery.update({
      where: { id: notificationId },
      data: { status: NotificationDeliveryStatus.delivered },
    });

    return true;
  }
}

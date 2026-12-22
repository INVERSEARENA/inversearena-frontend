import { prisma } from "../db/prisma";
import {
  ArenaMessageStatus,
  ArenaMessageType,
  type ArenaMessage,
  type MessageReport,
} from "@prisma/client";
import {
  consumeRateLimitKeys,
  getRateLimiter,
  getRoutePolicy,
  type RateLimitPolicyConfig,
} from "@inversearena/rate-limit";
import { publishArenaChatEvent } from "../cache/arenaPoller";

const MESSAGE_MAX_LENGTH = 200;
const REACTION_MAX_LENGTH = 2; // emoji length

export interface ArenaChatLimiter {
  consume(input: {
    arenaId: string;
    userId: string;
    messageType: ArenaMessageType;
  }): Promise<{ allowed: boolean; retryAfterSeconds: number }>;
}

export interface ArenaMessageServiceOptions {
  limiter?: ArenaChatLimiter;
  now?: () => number;
}

export class RateLimitExceededError extends Error {
  readonly retryAfterSeconds: number;
  readonly code = "CHAT_RATE_LIMITED";

  constructor(retryAfterSeconds: number) {
    super("Rate limit exceeded");
    this.name = "RateLimitExceededError";
    this.retryAfterSeconds = Math.max(1, Math.ceil(retryAfterSeconds));
  }
}

function createDefaultLimiter(): ArenaChatLimiter {
  return {
    async consume({ arenaId, userId, messageType }) {
      // Reactions can be budgeted separately in policy config via env overrides.
      const userPolicy: RateLimitPolicyConfig =
        messageType === ArenaMessageType.reaction
          ? {
              ...getRoutePolicy("ARENA_CHAT_USER"),
              keyPrefix: `${getRoutePolicy("ARENA_CHAT_USER").keyPrefix}:reaction`,
            }
          : getRoutePolicy("ARENA_CHAT_USER");
      const arenaPolicy: RateLimitPolicyConfig =
        messageType === ArenaMessageType.reaction
          ? {
              ...getRoutePolicy("ARENA_CHAT_ARENA"),
              keyPrefix: `${getRoutePolicy("ARENA_CHAT_ARENA").keyPrefix}:reaction`,
            }
          : getRoutePolicy("ARENA_CHAT_ARENA");

      const userLimiter = getRateLimiter(userPolicy);
      const arenaLimiter = getRateLimiter(arenaPolicy);

      // Enforce per-user first, then per-arena flood cap. Keys are bounded (no per-user in-memory map).
      const userDecision = await consumeRateLimitKeys(
        userLimiter,
        [`user:${userId}`],
        userPolicy.durationSeconds,
      );
      if (!userDecision.allowed) return userDecision;

      const arenaDecision = await consumeRateLimitKeys(
        arenaLimiter,
        [`arena:${arenaId}`],
        arenaPolicy.durationSeconds,
      );
      return arenaDecision;
    },
  };
}

export class ArenaMessageService {
  private readonly limiter: ArenaChatLimiter;

  constructor(options: ArenaMessageServiceOptions = {}) {
    this.limiter = options.limiter ?? createDefaultLimiter();
  }

  private getProfanityFilter(): (text: string) => string {
    // Simple profanity list - can be expanded
    const profanityList = ["badword1", "badword2"];
    return (text: string) => {
      let filtered = text;
      profanityList.forEach((word) => {
        const regex = new RegExp(word, "gi");
        filtered = filtered.replace(regex, "*".repeat(word.length));
      });
      return filtered;
    };
  }

  async postMessage(
    arenaId: string,
    userId: string,
    content: string,
    messageType: ArenaMessageType = ArenaMessageType.chat,
  ): Promise<ArenaMessage | null> {
    // Rejected before consuming budget (banned/blocked participants should not drain limits).
    // NOTE: arena-level ban model is not present in this schema snapshot; this hook is the enforcement point.
    const participant = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true },
    });
    if (!participant) {
      throw new Error("User not found");
    }

    const decision = await this.limiter.consume({
      arenaId,
      userId,
      messageType,
    });
    if (!decision.allowed) {
      throw new RateLimitExceededError(decision.retryAfterSeconds);
    }

    // Validation
    const maxLength =
      messageType === ArenaMessageType.reaction
        ? REACTION_MAX_LENGTH
        : MESSAGE_MAX_LENGTH;
    if (content.length > maxLength) {
      throw new Error(`Message exceeds maximum length of ${maxLength}`);
    }

    // Profanity filtering
    const filter = this.getProfanityFilter();
    const filteredContent =
      messageType === ArenaMessageType.chat ? filter(content) : content;

    const message = await prisma.arenaMessage.create({
      data: {
        arenaId,
        userId,
        content: filteredContent,
        messageType,
        status: ArenaMessageStatus.active,
      },
    });

    // Publish to stream
    publishArenaChatEvent({
      id: message.id,
      arenaId,
      type: "chat.message",
      payload: {
        id: message.id,
        userId,
        content: filteredContent,
        messageType,
        createdAt: message.createdAt.toISOString(),
      },
    });

    return message;
  }

  async getArenaMessages(
    arenaId: string,
    limit: number = 50,
    before?: string, // cursor format: "createdAt,id"
  ): Promise<ArenaMessage[]> {
    const where = {
      arenaId,
      status: ArenaMessageStatus.active,
    } as any;

    // Keyset pagination: before cursor filters to messages created before this timestamp
    if (before) {
      const [createdAtStr, cursorId] = before.split(",");
      const createdAt = new Date(createdAtStr);
      if (!isNaN(createdAt.getTime())) {
        where.OR = [
          { createdAt: { lt: createdAt } },
          {
            AND: [
              { createdAt: { equals: createdAt } },
              { id: { lt: cursorId } },
            ],
          },
        ];
      }
    }

    return prisma.arenaMessage.findMany({
      where,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: limit,
    });
  }

  /** The author of a message, or null when it does not exist. */
  async getMessageAuthor(messageId: string): Promise<string | null> {
    const message = await prisma.arenaMessage.findUnique({
      where: { id: messageId },
      select: { userId: true },
    });
    return message?.userId ?? null;
  }

  async muteMessage(
    messageId: string,
    arenaId?: string,
  ): Promise<ArenaMessage> {
    const message = await prisma.arenaMessage.update({
      where: { id: messageId },
      data: { status: ArenaMessageStatus.muted },
    });

    // Publish removal to stream if arena is known
    if (arenaId) {
      publishArenaChatEvent({
        id: messageId,
        arenaId,
        type: "chat.removed",
        payload: {
          messageId,
        },
      });
    }

    return message;
  }

  async reportMessage(
    messageId: string,
    reporterId: string,
    reason: string,
  ): Promise<MessageReport> {
    // Increment report count
    await prisma.arenaMessage.update({
      where: { id: messageId },
      data: { reportCount: { increment: 1 } },
    });

    return prisma.messageReport.create({
      data: {
        messageId,
        reporterId,
        reason,
        status: "pending",
      },
    });
  }

  async getMessageReports(
    limit: number = 50,
    offset: number = 0,
  ): Promise<MessageReport[]> {
    return prisma.messageReport.findMany({
      where: { status: "pending" },
      orderBy: { createdAt: "desc" },
      skip: offset,
      take: limit,
    });
  }

  async reviewReport(
    reportId: string,
    action: "dismiss" | "mute",
    messageId?: string,
  ): Promise<MessageReport> {
    const report = await prisma.messageReport.update({
      where: { id: reportId },
      data: { status: action === "dismiss" ? "dismissed" : "reviewed" },
    });

    if (action === "mute" && messageId) {
      await this.muteMessage(messageId);
    }

    return report;
  }

  async disableForCommitWindow(
    arenaId: string,
    duration: number = 300000, // 5 minutes
  ): Promise<void> {
    // Mark arena messages as temporarily read-only during commit window
    // This is handled at the route level - messages can still be fetched but not posted
  }
}

export const arenaMessageService = new ArenaMessageService();

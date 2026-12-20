import { Router, type RequestHandler } from "express";
import { z } from "zod";
import { asyncHandler } from "../middleware/validate";
import {
  ArenaMessageService,
  arenaMessageService,
  RateLimitExceededError,
  type ArenaChatLimiter,
} from "../services/arenaMessageService";
import { apiError } from "../utils/apiError";
import type { Request } from "express";

const PostMessageSchema = z.object({
  content: z.string().trim().min(1).max(200),
  messageType: z.enum(["chat", "reaction"]).default("chat"),
});

const GetMessagesSchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  before: z.string().optional(), // keyset cursor: "createdAt,id"
});

const ReportMessageSchema = z.object({
  reason: z.string().trim().min(1).max(500),
});

interface AuthRequest extends Request {
  wallet?: string;
}

export interface ArenaMessagesRouterDeps {
  requireAuth: RequestHandler;
  service?: ArenaMessageService;
  limiter?: ArenaChatLimiter;
}

export function createArenaMessagesRouter(
  requireAuthOrDeps: RequestHandler | ArenaMessagesRouterDeps,
) {
  const deps: ArenaMessagesRouterDeps =
    typeof requireAuthOrDeps === "function"
      ? { requireAuth: requireAuthOrDeps }
      : requireAuthOrDeps;
  const router = Router({ mergeParams: true });
  const service =
    deps.service ??
    (deps.limiter
      ? new ArenaMessageService({ limiter: deps.limiter })
      : arenaMessageService);

  router.post(
    "/:arenaId/messages",
    deps.requireAuth,
    asyncHandler(async (req: AuthRequest, res) => {
      const { arenaId } = req.params;
      const { content, messageType } = PostMessageSchema.parse(req.body);
      const userId = req.wallet;

      if (!userId) {
        return apiError(res, 401, "Unauthorized");
      }

      try {
        const message = await service.postMessage(
          arenaId,
          userId,
          content,
          messageType,
        );

        res.status(201).json({
          id: message?.id,
          content: message?.content,
          messageType: message?.messageType,
          createdAt: message?.createdAt.toISOString(),
        });
      } catch (error) {
        if (error instanceof RateLimitExceededError) {
          res.set("Retry-After", String(error.retryAfterSeconds));
          return res.status(429).json({
            error: {
              code: "CHAT_RATE_LIMITED",
              message: "Too many chat messages. Please retry later.",
              retryAfterSeconds: error.retryAfterSeconds,
            },
          });
        }
        const err = error as Error;
        if (err.message.includes("Rate limit")) {
          res.set("Retry-After", "1");
          return res.status(429).json({
            error: {
              code: "CHAT_RATE_LIMITED",
              message: "Too many chat messages. Please retry later.",
              retryAfterSeconds: 1,
            },
          });
        }
        if (err.message.includes("exceeds maximum")) {
          return apiError(res, 400, err.message);
        }
        throw error;
      }
    }),
  );

  router.get(
    "/:arenaId/messages",
    asyncHandler(async (req, res) => {
      const { arenaId } = req.params;
      const { limit, before } = GetMessagesSchema.parse(req.query);

      const messages = await service.getArenaMessages(arenaId, limit, before);

      // Compute next cursor from the last message
      const nextCursor =
        messages.length > 0
          ? `${messages[messages.length - 1].createdAt.toISOString()},${messages[messages.length - 1].id}`
          : null;

      res.json({
        messages: messages.map((msg) => ({
          id: msg.id,
          userId: msg.userId,
          content: msg.content,
          messageType: msg.messageType,
          reportCount: msg.reportCount,
          createdAt: msg.createdAt.toISOString(),
        })),
        nextCursor,
      });
    }),
  );

  router.post(
    "/:arenaId/messages/:messageId/report",
    deps.requireAuth,
    asyncHandler(async (req: AuthRequest, res) => {
      const { messageId } = req.params;
      const { reason } = ReportMessageSchema.parse(req.body);
      const userId = req.wallet;

      if (!userId) {
        return apiError(res, 401, "Unauthorized");
      }

      const report = await service.reportMessage(messageId, userId, reason);

      res.status(201).json({
        id: report.id,
        status: report.status,
        createdAt: report.createdAt.toISOString(),
      });
    }),
  );

  router.delete(
    "/:arenaId/messages/:messageId",
    deps.requireAuth,
    asyncHandler(async (req: AuthRequest, res) => {
      const { messageId, arenaId } = req.params;
      const userId = req.wallet;

      if (!userId) {
        return apiError(res, 401, "Unauthorized");
      }

      // Check if user is host or admin - for now just check if message is theirs
      if ((await service.getMessageAuthor(messageId)) !== userId) {
        return apiError(res, 403, "Forbidden");
      }

      await service.muteMessage(messageId, arenaId);

      res.json({ success: true });
    }),
  );

  return router;
}

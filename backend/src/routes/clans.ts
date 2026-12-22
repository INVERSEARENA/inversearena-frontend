import { Router, type RequestHandler } from "express";
import { z } from "zod";
import { asyncHandler } from "../middleware/validate";
import { ClanError, clanService } from "../services/clanService";
import { apiError } from "../utils/apiError";
import { cacheMiddleware } from "../middleware/cache";
import { publicCache } from "../middleware/cachePolicy";

const CreateClanSchema = z.object({
  name: z.string().trim().min(1).max(50),
  tag: z.string().trim().min(2).max(5),
  description: z.string().trim().max(500).optional(),
});

const JoinClanSchema = z.object({
  clanId: z.string().uuid(),
});

const UpdateRoleSchema = z.object({
  userId: z.string().uuid(),
  newRole: z.enum(["owner", "officer", "member"]),
});

const LeaderboardSchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

export function createClansRouter(requireAuth: RequestHandler) {
  const router = Router();

  router.post(
    "/",
    requireAuth,
    asyncHandler(async (req, res) => {
      const { name, tag, description } = CreateClanSchema.parse(req.body);
      const ownerAddress = req.user?.walletAddress;

      if (!ownerAddress) {
        throw apiError(401, "UNAUTHORIZED", "Unauthorized");
      }

      try {
        const clan = await clanService.createClan(name, tag, ownerAddress, description);

        res.status(201).json({
          id: clan.id,
          name: clan.name,
          tag: clan.tag,
          ownerAddress: clan.ownerAddress,
          memberCount: clan.memberCount,
          description: clan.description,
          createdAt: clan.createdAt.toISOString(),
        });
      } catch (error) {
        if (error instanceof ClanError) throw apiError(error.status, error.code, error.message);
        throw error;
      }
    }),
  );

  router.get(
    "/:clanId",
    cacheMiddleware(publicCache),
    asyncHandler(async (req, res) => {
      const { clanId } = req.params;

      const clan = await clanService.getClanById(clanId);

      if (!clan) {
        throw apiError(404, "CLAN_NOT_FOUND", "Clan not found");
      }

      res.json({
        id: clan.id,
        name: clan.name,
        tag: clan.tag,
        ownerAddress: clan.ownerAddress,
        memberCount: clan.memberCount,
        totalWins: clan.totalWins,
        totalStaked: clan.totalStaked,
        avgWinRate: clan.avgWinRate,
        joinPolicy: clan.joinPolicy,
        description: clan.description,
        imageUrl: clan.imageUrl,
        createdAt: clan.createdAt.toISOString(),
      });
    }),
  );

  router.get(
    "/tag/:tag",
    cacheMiddleware(publicCache),
    asyncHandler(async (req, res) => {
      const { tag } = req.params;

      const clan = await clanService.getClanByTag(tag);

      if (!clan) {
        throw apiError(404, "CLAN_NOT_FOUND", "Clan not found");
      }

      res.json({
        id: clan.id,
        name: clan.name,
        tag: clan.tag,
        ownerAddress: clan.ownerAddress,
        memberCount: clan.memberCount,
        totalWins: clan.totalWins,
        totalStaked: clan.totalStaked,
        avgWinRate: clan.avgWinRate,
        joinPolicy: clan.joinPolicy,
        createdAt: clan.createdAt.toISOString(),
      });
    }),
  );

  router.post(
    "/:clanId/join",
    requireAuth,
    asyncHandler(async (req, res) => {
      const { clanId } = req.params;
      const userId = req.user?.walletAddress;

      if (!userId) {
        throw apiError(401, "UNAUTHORIZED", "Unauthorized");
      }

      try {
        const member = await clanService.joinClan(clanId, userId);

        res.status(201).json({
          id: member.id,
          clanId: member.clanId,
          userId: member.userId,
          role: member.role,
          joinedAt: member.joinedAt.toISOString(),
        });
      } catch (error) {
        if (error instanceof ClanError) throw apiError(error.status, error.code, error.message);
        throw error;
      }
    }),
  );

  router.post(
    "/:clanId/leave",
    requireAuth,
    asyncHandler(async (req, res) => {
      const { clanId } = req.params;
      const userId = req.user?.walletAddress;

      if (!userId) {
        throw apiError(401, "UNAUTHORIZED", "Unauthorized");
      }

      try {
        await clanService.leaveClan(clanId, userId);
        res.json({ success: true });
      } catch (error) {
        if (error instanceof ClanError) throw apiError(error.status, error.code, error.message);
        throw error;
      }
    }),
  );

  router.post(
    "/:clanId/kick/:userId",
    requireAuth,
    asyncHandler(async (req, res) => {
      const { clanId, userId } = req.params;
      const adminId = req.user?.walletAddress;

      if (!adminId) {
        throw apiError(401, "UNAUTHORIZED", "Unauthorized");
      }

      try {
        await clanService.kickMember(clanId, userId, adminId);
        res.json({ success: true });
      } catch (error) {
        if (error instanceof ClanError) throw apiError(error.status, error.code, error.message);
        throw error;
      }
    }),
  );

  router.post(
    "/:clanId/members/:userId/role",
    requireAuth,
    asyncHandler(async (req, res) => {
      const { clanId, userId } = req.params;
      const { newRole } = UpdateRoleSchema.parse(req.body);
      const adminId = req.user?.walletAddress;

      if (!adminId) {
        throw apiError(401, "UNAUTHORIZED", "Unauthorized");
      }

      try {
        const updated = await clanService.updateMemberRole(clanId, userId, newRole, adminId);

        res.json({
          id: updated.id,
          role: updated.role,
        });
      } catch (error) {
        if (error instanceof ClanError) throw apiError(error.status, error.code, error.message);
        throw error;
      }
    }),
  );

  router.get(
    "/:clanId/members",
    cacheMiddleware(publicCache),
    asyncHandler(async (req, res) => {
      const { clanId } = req.params;

      const members = await clanService.getClanMembers(clanId);

      res.json({
        members: members.map((m) => ({
          id: m.id,
          userId: m.userId,
          role: m.role,
          joinedAt: m.joinedAt.toISOString(),
        })),
      });
    }),
  );

  router.get(
    "/leaderboard",
    cacheMiddleware(publicCache),
    asyncHandler(async (req, res) => {
      const { limit } = LeaderboardSchema.parse(req.query);

      const clans = await clanService.getClanLeaderboard(limit);

      res.json({
        clans: clans.map((clan) => ({
          id: clan.id,
          name: clan.name,
          tag: clan.tag,
          memberCount: clan.memberCount,
          totalWins: clan.totalWins,
          totalStaked: clan.totalStaked,
          avgWinRate: clan.avgWinRate,
          rank: 0, // Will be populated by frontend based on order
        })),
      });
    }),
  );

  return router;
}

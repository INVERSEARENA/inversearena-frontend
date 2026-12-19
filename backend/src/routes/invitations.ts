import { Router, type RequestHandler } from "express";
import { z } from "zod";
import { asyncHandler } from "../middleware/validate";
import { apiError } from "../utils/apiError";
import { InvitationService } from "../services/invitationService";
import { ArenaRepository } from "../services/arenaRepository";
import { randomUUID } from "crypto";
import { STRING_LIMITS, boundedString } from "../validation/payloadLimits";

export function createInvitationsRouter(authMiddleware: RequestHandler): Router {
  const router = Router();
  const invitationService = new InvitationService();
  const arenas = new ArenaRepository();

  const requireArenaCreator = async (arenaId: string, wallet: string, action: string) => {
    const creator = await arenas.findCreator(arenaId);
    if (creator === null) {
      throw apiError(404, "ARENA_NOT_FOUND", `Arena ${arenaId} not found`);
    }
    if (creator !== wallet) {
      throw apiError(403, "FORBIDDEN", `Only the arena creator can ${action}`);
    }
  };

  /**
   * POST /api/arenas/:id/invitations
   * Create a new shareable invitation link for an arena.
   * Only the arena creator can create invitations.
   */
  router.post(
    "/:id/invitations",
    authMiddleware,
    asyncHandler(async (req, res) => {
      const arenaId = req.params.id;
      const createdBy = req.user?.walletAddress;

      if (!createdBy) {
        throw apiError(401, "UNAUTHORIZED", "User wallet address required");
      }

      if (!arenaId) {
        throw apiError(400, "INVALID_ARENA_ID", "Arena ID is required");
      }

      await requireArenaCreator(arenaId, createdBy, "generate invitations");

      const invitation = await invitationService.createInvitation(arenaId, createdBy);

      // Store the invitation in database
      await invitationService.saveInvitation(invitation);

      res.status(201).json({
        invitation: {
          code: invitation.code,
          arenaId: invitation.arenaId,
          expiresAt: invitation.expiresAt.toISOString(),
          maxUses: invitation.maxUses,
          shareUrl: `/arenas/${arenaId}/join?invite=${invitation.code}`,
        },
        requestId: randomUUID(),
      });
    }),
  );

  /**
   * POST /api/arenas/:id/invitations/verify
   * Verify an invitation code before joining an arena.
   * This allows clients to validate invitations without performing a join.
   */
  router.post(
    "/:id/invitations/verify",
    asyncHandler(async (req, res) => {
      const { code } = z.object({ code: boundedString(STRING_LIMITS.shortText).min(1) }).parse(req.body);
      const arenaId = req.params.id;

      if (!arenaId) {
        throw apiError(400, "INVALID_ARENA_ID", "Arena ID is required");
      }

      const verification = await invitationService.verifyInvitation(code, arenaId);

      if (!verification.isValid) {
        res.status(403).json({
          isValid: false,
          error: verification.error,
          requestId: randomUUID(),
        });
        return;
      }

      res.json({
        isValid: true,
        invitation: {
          arenaId: verification.invitation!.arenaId,
          expiresAt: verification.invitation!.expiresAt.toISOString(),
          usedCount: verification.invitation!.usedCount,
          maxUses: verification.invitation!.maxUses,
          remainingUses: verification.invitation!.maxUses - verification.invitation!.usedCount,
        },
        requestId: randomUUID(),
      });
    }),
  );

  /**
   * GET /api/arenas/:id/invitations
   * List all active invitations for an arena.
   * Only the arena creator can view the list.
   */
  router.get(
    "/:id/invitations",
    authMiddleware,
    asyncHandler(async (req, res) => {
      const arenaId = req.params.id;
      const userWallet = req.user?.walletAddress;

      if (!userWallet) {
        throw apiError(401, "UNAUTHORIZED", "User wallet address required");
      }

      if (!arenaId) {
        throw apiError(400, "INVALID_ARENA_ID", "Arena ID is required");
      }

      await requireArenaCreator(arenaId, userWallet, "view invitations");

      const invitations = await invitationService.listInvitations(arenaId);

      res.json({
        invitations: invitations.map((inv) => ({
          code: inv.code,
          createdAt: inv.createdAt.toISOString(),
          expiresAt: inv.expiresAt.toISOString(),
          usedCount: inv.usedCount,
          maxUses: inv.maxUses,
          remainingUses: inv.maxUses - inv.usedCount,
          isActive: inv.isActive,
          shareUrl: `/arenas/${arenaId}/join?invite=${inv.code}`,
        })),
        requestId: randomUUID(),
      });
    }),
  );

  /**
   * POST /api/arenas/:id/invitations/:code/revoke
   * Revoke an invitation link.
   */
  router.post(
    "/:id/invitations/:code/revoke",
    authMiddleware,
    asyncHandler(async (req, res) => {
      const { id: arenaId, code } = req.params;
      const userWallet = req.user?.walletAddress;

      if (!userWallet) {
        throw apiError(401, "UNAUTHORIZED", "User wallet address required");
      }

      await requireArenaCreator(arenaId, userWallet, "revoke invitations");

      await invitationService.revokeInvitation(code, arenaId);

      res.json({
        success: true,
        message: "Invitation revoked",
        requestId: randomUUID(),
      });
    }),
  );

  return router;
}

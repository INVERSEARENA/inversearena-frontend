import { Router, type RequestHandler } from "express";
import { z } from "zod";
import { asyncHandler } from "../middleware/validate";
import { jackpotService } from "../services/jackpotService";
import { apiError } from "../utils/apiError";
import { cacheMiddleware } from "../middleware/cache";
import { publicCache } from "../middleware/cachePolicy";

const GetJackpotSchema = z.object({
  stakeToken: z.string().trim().min(1).max(32),
});

const GetHistorySchema = z.object({
  stakeToken: z.string().trim().min(1).max(32),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

const GetMyAwardsSchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

/** Award projection shared by the history and "my awards" endpoints (#1903). */
function serializeAward(award: {
  id: string;
  jackpotId: string;
  arenaId: string;
  winnerId: string;
  amountAtomic: bigint;
  awardReason: string;
  status: string;
  failureReason: string | null;
  txHash: string | null;
  paidAt: Date | null;
  createdAt: Date;
}) {
  return {
    id: award.id,
    jackpotId: award.jackpotId,
    arenaId: award.arenaId,
    winnerId: award.winnerId,
    amountAtomic: award.amountAtomic.toString(),
    awardReason: award.awardReason,
    status: award.status,
    failureReason: award.failureReason,
    txHash: award.txHash,
    paidAt: award.paidAt?.toISOString() ?? null,
    createdAt: award.createdAt.toISOString(),
  };
}

export function createJackpotsRouter(requireAuth: RequestHandler) {
  const router = Router();

  router.get(
    "/:stakeToken",
    cacheMiddleware(publicCache),
    asyncHandler(async (req, res) => {
      const { stakeToken } = GetJackpotSchema.parse(req.params);
      const jackpot = await jackpotService.getJackpotByToken(stakeToken);

      if (!jackpot) {
        throw apiError(404, "JACKPOT_NOT_FOUND", "Jackpot not found");
      }

      res.json({
        id: jackpot.id,
        stakeToken: jackpot.stakeToken,
        balanceAtomic: jackpot.balanceAtomic.toString(),
        // #1903: the funded on-chain balance and its reconciliation stamp, so
        // clients can show a promise that is actually backed on-chain.
        onChainBalanceAtomic: jackpot.onChainBalanceAtomic?.toString() ?? null,
        fundingTxHash: jackpot.fundingTxHash,
        lastReconciledAt: jackpot.lastReconciledAt?.toISOString() ?? null,
        shareBps: jackpot.shareBps,
        awardRule: jackpot.awardRule,
        awardThreshold: jackpot.awardThreshold,
        createdAt: jackpot.createdAt.toISOString(),
      });
    }),
  );

  router.get(
    "/:stakeToken/history",
    cacheMiddleware(publicCache),
    asyncHandler(async (req, res) => {
      const { stakeToken, limit } = GetHistorySchema.parse({
        ...req.params,
        ...req.query,
      });

      const awards = await jackpotService.getJackpotHistory(stakeToken, limit);

      res.json({ awards: awards.map(serializeAward) });
    }),
  );

  /**
   * GET /api/jackpots/me/awards (#1903)
   * The signed-in player's jackpot awards with payout status and tx hash, for
   * the profile and claim inbox. Not a `:stakeToken` route, so it cannot be
   * shadowed by the parameterized reads above.
   */
  router.get(
    "/me/awards",
    requireAuth,
    asyncHandler(async (req, res) => {
      const { limit } = GetMyAwardsSchema.parse(req.query);
      const userId = req.user?.id;
      if (!userId) {
        throw apiError(401, "UNAUTHORIZED", "Unauthorized");
      }
      const awards = await jackpotService.getWinnerAwards(userId, limit);
      res.json({ awards: awards.map(serializeAward) });
    }),
  );

  /**
   * POST /api/jackpots/:stakeToken/reconcile (#1903)
   * Reconciles the database balance with the funded on-chain balance. Auth'd:
   * the write updates reconciliation columns operators rely on.
   */
  router.post(
    "/:stakeToken/reconcile",
    requireAuth,
    asyncHandler(async (req, res) => {
      const { stakeToken } = GetJackpotSchema.parse(req.params);
      const result = await jackpotService.reconcileBalance(stakeToken);
      if (!result) {
        throw apiError(404, "JACKPOT_NOT_FOUND", "Jackpot not found");
      }
      res.json(result);
    }),
  );

  return router;
}

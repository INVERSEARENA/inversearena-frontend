import { Router } from "express";
import { asyncHandler } from "../middleware/validate";
import type { RequestHandler } from "express";
import { withPrisma } from "../services/boundServices";
import { ReferralService } from "../services/referralService";
import { apiError } from "../utils/apiError";
import { z } from "zod";
import type { PaymentService } from "../services/paymentService";
import type { TransactionRepository } from "../repositories/transactionRepository";

const ApplyReferralCodeSchema = z.object({
  code: z.string().trim().min(1),
});

export function createReferralsRouter(
  authMiddleware: RequestHandler,
  adminAuthMiddleware?: RequestHandler,
  paymentService?: Pick<PaymentService, "createPayoutTransaction">,
  transactions?: TransactionRepository,
  rewardBps = 500,
): Router {
  const router = Router();
  const referralService = withPrisma(ReferralService)(rewardBps, paymentService, transactions);

  /**
   * GET /api/referrals/code
   * Get or create the player's referral code
   */
  router.get(
    "/code",
    authMiddleware,
    asyncHandler(async (req, res) => {
      const userId = req.user?.id;
      if (!userId) throw apiError(401, "UNAUTHORIZED", "Unauthorized");

      const code = await referralService.getOrCreateReferralCode(userId);
      res.json({ code });
    })
  );

  /**
   * GET /api/referrals/dashboard
   * Get referral dashboard with stats and referrals list
   */
  router.get(
    "/dashboard",
    authMiddleware,
    asyncHandler(async (req, res) => {
      const userId = req.user?.id;
      if (!userId) throw apiError(401, "UNAUTHORIZED", "Unauthorized");

      await referralService.reconcileSubmittedPayouts();
      const dashboard = await referralService.getReferralDashboard(userId);
      res.json(dashboard);
    })
  );

  if (adminAuthMiddleware) {
    router.post(
      "/settle",
      adminAuthMiddleware,
      asyncHandler(async (_req, res) => {
        const result = await referralService.settleQualified();
        res.json(result);
      }),
    );
  }

  /**
   * POST /api/referrals/apply
   * Apply a referral code during signup/login
   */
  router.post(
    "/apply",
    authMiddleware,
    asyncHandler(async (req, res) => {
      const userId = req.user?.id;
      if (!userId) throw apiError(401, "UNAUTHORIZED", "Unauthorized");

      const { code } = ApplyReferralCodeSchema.parse(req.body);

      const referrerId = await referralService.attributeSignup(code, userId);
      if (!referrerId) {
        throw apiError(
          400,
          "INVALID_REFERRAL_CODE",
          "Invalid or expired referral code"
        );
      }

      res.json({ success: true, referrerId });
    })
  );

  return router;
}

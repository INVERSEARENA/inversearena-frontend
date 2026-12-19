import { Router } from "express";
import { asyncHandler } from "../middleware/validate";
import type { UsersController } from "../controllers/users.controller";
import type { Request, RequestHandler } from "express";
import { withPrisma, bindPrisma } from "../services/boundServices";
import { ActiveStakeLimitsService, MAX_ACTIVE_STAKE_USDC } from "../services/activeStakeLimitsService";
import {
  PlayerLimitError,
  playerLimitsService,
} from "../services/playerLimitsService";
import { AliasService } from "../services/aliasService";
import { createWatchlistRouter } from "./watchlist";
import { createClaimInboxRouter } from "./claimInbox";
import { WeeklyDigestService } from "../services/weeklyDigestService";
import type { TransactionRepository } from "../repositories/transactionRepository";
import { apiError } from "../utils/apiError";
import { z } from "zod";

import {
  lookupPublicUserProfile,
  getUserPrivacySettings,
  updateUserPrivacySettings,
  ProfileNotFoundError,
} from "../services/userProfileService";
import { updateUserProfile } from "../services/profileEditService";
import {
  getAvatar,
  removeAvatar,
  signAvatarUpload,
  storeAvatar,
  type AvatarContentType,
} from "../services/avatarService";

const PrivacyUpdateSchema = z.object({
  hideHistory: z.boolean().optional(),
  hideFromSearch: z.boolean().optional(),
});

const AtomicAmountMapSchema = z.record(
  z.string().trim().min(1).max(32),
  z.string().regex(/^\d+$/, "Amounts must be non-negative atomic integers"),
);

const PlayerLimitsUpdateSchema = z.object({
  dailySpendAtomic: AtomicAmountMapSchema.optional(),
  weeklySpendAtomic: AtomicAmountMapSchema.optional(),
  monthlySpendAtomic: AtomicAmountMapSchema.optional(),
  maxConcurrentArenas: z.number().int().min(1).max(1000).nullable().optional(),
  selfExclusionUntil: z.string().datetime().nullable().optional(),
  sessionReminderMinutes: z.number().int().min(1).max(1440).nullable().optional(),
});

const AliasUpdateSchema = z.object({
  alias: z
    .string()
    .trim()
    .min(3, "Alias must be at least 3 characters")
    .max(32, "Alias must be at most 32 characters")
    .regex(
      /^[a-zA-Z0-9_-]+$/,
      "Alias may only contain letters, numbers, underscores, and hyphens",
    ),
});

const ProfileUpdateSchema = z
  .object({
    displayName: z.string().trim().max(64).nullish(),
    bio: z.string().max(280).nullish(),
  })
  .refine((value) => value.displayName !== undefined || value.bio !== undefined, {
    message: "At least one profile field is required",
  });

const AvatarSignSchema = z.object({
  contentType: z.enum(["image/jpeg", "image/png"]),
  size: z.number().int().positive(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
});

const AvatarUploadSchema = z.object({
  token: z.string().min(1),
  data: z.string().min(1),
});

export function createUsersRouter(
  controller: UsersController,
  authMiddleware: RequestHandler,
  /**
   * Required, not optional.
   *
   * The claim inbox reads payouts from here. An omitted repository would fall
   * back to an empty in-memory store and serve every wallet a permanently
   * empty inbox — a silent failure that looks exactly like "you have nothing
   * to claim" while money is outstanding.
   */
  transactions: TransactionRepository,
): Router {
  const router = Router();
  const stakeService = withPrisma(ActiveStakeLimitsService)();
  const aliasService = withPrisma(AliasService)();

  // Protected — requires valid JWT
  router.get("/me", authMiddleware, asyncHandler(controller.me));
  router.get("/me/activity", authMiddleware, asyncHandler(controller.activity));

  // ── Issue #1411 — Active stake limit ────────────────────────────────────────
  /**
   * GET /api/users/me/stake-limit
   * Returns the player's current active stake and the configured limit.
   * The frontend uses this to disable / warn before the JoinArenaModal fires.
   */
  router.get(
    "/me/stake-limit",
    authMiddleware,
    asyncHandler(async (req, res) => {
      const userId = req.user?.id;
      if (!userId) throw apiError(401, "UNAUTHORIZED", "Unauthorized");

      const current = await stakeService.getActiveStake(userId);
      res.json({
        currentActiveStake: current,
        limit: MAX_ACTIVE_STAKE_USDC,
        remainingCapacity: Math.max(0, MAX_ACTIVE_STAKE_USDC - current),
        limitExceeded: current >= MAX_ACTIVE_STAKE_USDC,
      });
    }),
  );

  // ── Issue #1902 — Responsible-play limits ───────────────────────────────────
  const requireUserId = (req: Request): string => {
    const userId = req.user?.id;
    if (!userId) throw apiError(401, "UNAUTHORIZED", "Unauthorized");
    return userId;
  };
  /** GET /api/users/me/limits — current limits, staged increases and budgets. */
  router.get(
    "/me/limits",
    authMiddleware,
    asyncHandler(async (req, res) => {
      const userId = requireUserId(req);
      const limits = await playerLimitsService.applyPendingIncreases(userId);
      const assets = new Set([
        ...Object.keys(limits.dailyLimitAtomic),
        ...Object.keys(limits.weeklyLimitAtomic),
        ...Object.keys(limits.monthlyLimitAtomic),
      ]);
      const budgets: Record<string, unknown> = {};
      for (const asset of assets) {
        budgets[asset] = await playerLimitsService.getRemainingBudget(userId, asset);
      }
      res.json({ ...limits, budgets });
    }),
  );

  /** PUT /api/users/me/limits — decreases now, increases after cooling-off. */
  router.put(
    "/me/limits",
    authMiddleware,
    asyncHandler(async (req, res) => {
      const userId = requireUserId(req);
      const input = PlayerLimitsUpdateSchema.parse(req.body);
      res.json(await playerLimitsService.updateLimits(userId, input));
    }),
  );

  /** POST /api/users/me/limits/apply-pending — commit matured increases. */
  router.post(
    "/me/limits/apply-pending",
    authMiddleware,
    asyncHandler(async (req, res) => {
      res.json(await playerLimitsService.applyPendingIncreases(requireUserId(req)));
    }),
  );

  /** GET /api/users/me/limits/budget?asset=USDC — remaining spend budget. */
  router.get(
    "/me/limits/budget",
    authMiddleware,
    asyncHandler(async (req, res) => {
      const userId = requireUserId(req);
      const asset = z.string().trim().min(1).max(32).parse(req.query.asset);
      res.json({ asset, remaining: await playerLimitsService.getRemainingBudget(userId, asset) });
    }),
  );

  /** POST /api/users/me/limits/check — typed preflight for join flows. */
  router.post(
    "/me/limits/check",
    authMiddleware,
    asyncHandler(async (req, res) => {
      const userId = requireUserId(req);
      const body = z.object({
        arenaId: z.string().min(1),
        asset: z.string().min(1).max(32),
        amountAtomic: z.string().regex(/^\d+$/),
      }).parse(req.body);
      try {
        const result = await playerLimitsService.assertJoinAllowed({
          userId,
          ...body,
          amountAtomic: BigInt(body.amountAtomic),
        });
        res.json({ allowed: true, remaining: result.remaining });
      } catch (error) {
        if (error instanceof PlayerLimitError) {
          throw apiError(error.status, error.code, error.message, error.details);
        }
        throw error;
      }
    }),
  );

  // ── Issue #1742 — Privacy settings ──────────────────────────────────────────
  router.get(
    "/me/privacy",
    authMiddleware,
    asyncHandler(async (req, res) => {
      const userId = req.user?.id;
      if (!userId) throw apiError(401, "UNAUTHORIZED", "Unauthorized");
      const settings = await getUserPrivacySettings(userId);
      res.json(settings);
    }),
  );

  router.put(
    "/me/privacy",
    authMiddleware,
    asyncHandler(async (req, res) => {
      const userId = req.user?.id;
      if (!userId) throw apiError(401, "UNAUTHORIZED", "Unauthorized");
      const parsed = PrivacyUpdateSchema.parse(req.body);
      const updated = await updateUserPrivacySettings(userId, parsed);
      res.json(updated);
    }),
  );

  router.patch(
    "/me/profile",
    authMiddleware,
    asyncHandler(async (req, res) => {
      const userId = req.user?.id;
      if (!userId) throw apiError(401, "UNAUTHORIZED", "Unauthorized");
      const parsed = ProfileUpdateSchema.parse(req.body);
      res.json(
        await updateUserProfile(userId, {
          ...(parsed.displayName !== undefined ? { displayName: parsed.displayName } : {}),
          ...(parsed.bio !== undefined ? { bio: parsed.bio } : {}),
        }),
      );
    }),
  );

  router.post(
    "/me/avatar/sign",
    authMiddleware,
    asyncHandler(async (req, res) => {
      const userId = req.user?.id;
      if (!userId) throw apiError(401, "UNAUTHORIZED", "Unauthorized");
      const parsed = AvatarSignSchema.parse(req.body);
      res.json(
        signAvatarUpload(userId, {
          contentType: parsed.contentType as AvatarContentType,
          size: parsed.size,
          width: parsed.width,
          height: parsed.height,
        }),
      );
    }),
  );

  router.put(
    "/me/avatar",
    authMiddleware,
    asyncHandler(async (req, res) => {
      const userId = req.user?.id;
      if (!userId) throw apiError(401, "UNAUTHORIZED", "Unauthorized");
      const parsed = AvatarUploadSchema.parse(req.body);
      res.json({ avatarUrl: await storeAvatar(userId, parsed.token, parsed.data) });
    }),
  );

  router.delete(
    "/me/avatar",
    authMiddleware,
    asyncHandler(async (req, res) => {
      const userId = req.user?.id;
      if (!userId) throw apiError(401, "UNAUTHORIZED", "Unauthorized");
      await removeAvatar(userId);
      res.status(204).end();
    }),
  );

  router.get(
    "/avatar/:userId",
    asyncHandler(async (req, res) => {
      const avatar = await getAvatar(req.params.userId);
      res.setHeader("Cache-Control", "private, max-age=300");
      res.type(avatar.contentType).send(Buffer.from(avatar.data.split(",")[1] ?? "", "base64"));
    }),
  );

  // ── Issue #1742 — Public profile by alias or wallet address ─────────────────
  router.get(
    "/public/:aliasOrAddress",
    asyncHandler(async (req, res) => {
      const target = req.params.aliasOrAddress?.trim();
      if (!target) throw apiError(400, "INVALID_TARGET", "Alias or wallet address is required");
      try {
        const profile = await lookupPublicUserProfile(target);
        res.json(profile);
      } catch (err) {
        if (err instanceof ProfileNotFoundError) {
          throw apiError(404, "PLAYER_NOT_FOUND", `Player profile '${target}' not found`);
        }
        throw err;
      }
    }),
  );

  // ── Issue #1414 — Player aliases ────────────────────────────────────────────
  /**
   * PUT /api/users/me/alias
   * Set or update the calling user's public display alias.
   * Uniqueness and profanity checks are enforced by AliasService.
   */
  router.put(
    "/me/alias",
    authMiddleware,
    asyncHandler(async (req, res) => {
      const userId = req.user?.id;
      if (!userId) throw apiError(401, "UNAUTHORIZED", "Unauthorized");

      const { alias } = AliasUpdateSchema.parse(req.body);
      const updated = await aliasService.setAlias(userId, alias);
      res.json(updated);
    }),
  );

  /**
   * GET /api/users/me/alias/history
   * Returns the rotation history of the calling user's aliases (newest first).
   * Wallet addresses are never included in the response.
   */
  router.get(
    "/me/alias/history",
    authMiddleware,
    asyncHandler(async (req, res) => {
      const userId = req.user?.id;
      if (!userId) throw apiError(401, "UNAUTHORIZED", "Unauthorized");

      const history = await aliasService.getAliasHistory(userId);
      res.json({ history });
    }),
  );

  /**
   * GET /api/users/alias/:alias
   * Public lookup: resolves an alias to its anonymised public profile.
   * Never exposes wallet addresses.
   */
  router.get(
    "/alias/:alias",
    asyncHandler(async (req, res) => {
      const alias = req.params.alias?.trim();
      if (!alias) throw apiError(400, "INVALID_ALIAS", "Alias is required");

      const profile = await aliasService.resolvePublicProfile(alias);
      if (!profile) throw apiError(404, "ALIAS_NOT_FOUND", `Alias '${alias}' not found`);

      res.json(profile);
    }),
  );

  // Issue #1402 — Arena watchlist, mounted from its own module (see
  // routes/watchlist.ts for why: this router already imports
  // ActiveStakeLimitsService, which has a pre-existing broken metrics
  // import unrelated to this change and blocks any test that imports
  // this file).
  router.use(bindPrisma(createWatchlistRouter)(authMiddleware));

  // Issue #1489 — wallet-scoped claim and refund inbox. In its own module for
  // the same reason as the watchlist above: routes/claimInbox.ts must stay
  // importable without pulling in services whose metric imports are broken.
  router.use(bindPrisma(createClaimInboxRouter)(authMiddleware, transactions));

  // Issue #1747 — Weekly activity digests for players and hosts.
  const digestService = withPrisma(WeeklyDigestService)();
  router.get(
    "/me/digest/weekly",
    authMiddleware,
    asyncHandler(async (req, res) => {
      const userId = req.user?.id;
      if (!userId) throw apiError(401, "UNAUTHORIZED", "Unauthorized");

      const now = new Date();
      const weekStart = new Date(now.getTime() - 7 * 86_400_000);
      const digest = await digestService.buildUserDigest(userId, weekStart, now);
      res.json({ digest });
    }),
  );

  return router;
}

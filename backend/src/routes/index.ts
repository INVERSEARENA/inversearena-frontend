import { Router, RequestHandler } from "express";
import { createPayoutsRouter } from "./payouts";
import { createWorkerRouter } from "./worker";
import { createAuthRouter } from "./auth";
import { createUsersRouter } from "./users";
import { createTransactionsRouter } from "./transactions";
import { createTransactionIntentsRouter } from "./transactionIntents";
import { createOracleRouter } from "./oracle";
import { createArenasRouter } from "./arenas";
import { createLeaderboardRouter } from "./leaderboard";
import { createPoolsRouter } from "./pools";
import { createDocsRouter } from "./docs";
import { createArenaReplayRouter } from "./arenaReplay";
import { createNotificationPreferencesRouter } from "./notificationPreferences";
import { createEmailRouter } from "./email";
import { createPushSubscriptionsRouter } from "./pushSubscriptions";
import { createPortfolioExposureRouter } from "./portfolioExposure";
import { createStakingPositionsRouter } from "./stakingPositions";
import { createCancellationRecoveryRouter } from "./cancellationRecovery";
import { createConfigRouter } from "./config";
import { createStatsRouter } from "./stats";
import { createWebhooksRouter } from "./webhooks";
import { createInvitationsRouter } from "./invitations";
import { createRoundProofBundleRouter } from "./roundProofBundle";
import { createLobbyReservationRouter } from "./lobbyReservation";
import { createDashboardRouter } from "./dashboard";
import { createCreatorRouter } from "./creator";
import { createCreatorTemplatesRouter } from "./creatorTemplates";
import { createCreatorSeriesRouter } from "./creatorSeries";
import { createHostWhitelistRouter } from "./hostWhitelist";
import { createJackpotsRouter } from "./jackpots";
import { createArenaMessagesRouter } from "./arenaMessages";
import { createFollowsRouter } from "./follows";
import { createClansRouter } from "./clans";
import { createReferralsRouter } from "./referrals";
import { createDatasetsRouter } from "./datasets";
import { createPricesRouter } from "./prices";
import { createDeadLetterRouter } from "./deadLetters";
import type { PrismaClient } from "@prisma/client";
import type { PriceService } from "../services/priceService";
import type { DeadLetterService } from "../services/deadLetterService";
import type { AdminService } from "../services/adminService";
import type { PayoutsController } from "../controllers/payouts.controller";
import type { WorkerController } from "../controllers/worker.controller";
import type { AuthController } from "../controllers/auth.controller";
import type { UsersController } from "../controllers/users.controller";
import type { LeaderboardController } from "../controllers/leaderboard.controller";
import type { TransactionsController } from "../controllers/transactions.controller";
import type { TransactionIntentsController } from "../controllers/transactionIntents.controller";
import type { AuthService } from "../services/authService";
import type { RoundProofBundleService } from "../services/roundProofBundleService";
import type { TransactionRepository } from "../repositories/transactionRepository";
import type { LandingStatsService } from "../services/landingStatsService";
import type { NetworkStatsService } from "../services/networkStatsService";
import type { RevalidationService } from "../services/revalidationService";
import type { PaymentService } from "../services/paymentService";
import { getPaymentConfig } from "../config/paymentConfig";

export function createApiRouter(
  payoutsController: PayoutsController,
  workerController: WorkerController,
  authController: AuthController,
  usersController: UsersController,
  leaderboardController: LeaderboardController,
  transactionsController: TransactionsController,
  transactionIntentsController: TransactionIntentsController,
  adminAuthMiddleware: RequestHandler,
  requireAuth: RequestHandler,
  authService: AuthService,
  roundProofBundleService: RoundProofBundleService,
  transactions: TransactionRepository,
  landingStatsService?: LandingStatsService,
  revalidationService?: RevalidationService,
  prisma?: PrismaClient,
  priceService?: PriceService,
  deadLetterService?: DeadLetterService,
  adminService?: AdminService,
  paymentService?: PaymentService,
  networkStatsService?: NetworkStatsService,
): Router {
  const router = Router();

  router.use(createDocsRouter());
  router.use("/config", createConfigRouter());
  if (landingStatsService) {
    router.use("/stats", createStatsRouter(landingStatsService, networkStatsService));
  }
  if (revalidationService) {
    router.use("/webhooks", createWebhooksRouter(revalidationService));
  }
  router.use("/auth", createAuthRouter(authController, requireAuth));
  router.use(
    "/users",
    createUsersRouter(usersController, requireAuth, transactions),
  );
  router.use(
    "/payouts",
    createPayoutsRouter(payoutsController, authService, adminAuthMiddleware),
  );
  router.use(
    "/worker",
    createWorkerRouter(workerController, adminAuthMiddleware),
  );
  router.use(
    "/transactions",
    requireAuth,
    createTransactionsRouter(transactionsController),
  );
  // Deliberately not requireAuth-gated: the frontend has no wallet-login
  // (JWT) flow wired up anywhere yet (see docs/TRANSACTION_INTENTS.md §1).
  // Ownership is self-reported via `ownerWallet` in the request body/query.
  router.use(
    "/transaction-intents",
    createTransactionIntentsRouter(transactionIntentsController),
  );
  router.use("/oracle", createOracleRouter(adminAuthMiddleware));
  router.use("/arenas", createArenasRouter(requireAuth));
  router.use("/arenas", createArenaReplayRouter(requireAuth));
  router.use("/arenas", createCancellationRecoveryRouter(requireAuth));
  router.use("/arenas", createInvitationsRouter(requireAuth));
  router.use("/arenas", createLobbyReservationRouter(requireAuth));
  router.use("/pools", createPoolsRouter(requireAuth));
  router.use(
    "/rounds",
    createRoundProofBundleRouter(requireAuth, roundProofBundleService),
  );
  router.use("/users", createNotificationPreferencesRouter(requireAuth));
  router.use(createEmailRouter(requireAuth));
  router.use("/users", createPushSubscriptionsRouter(requireAuth));
  router.use("/users", createPortfolioExposureRouter(requireAuth));
  router.use("/users", createStakingPositionsRouter(requireAuth));
  router.use(
    "/leaderboard",
    createLeaderboardRouter(leaderboardController, requireAuth),
  );
  router.use("/dashboard", createDashboardRouter(requireAuth));
  router.use("/creator/templates", createCreatorTemplatesRouter(requireAuth));
  router.use("/creator/series", createCreatorSeriesRouter(requireAuth));
  router.use("/creator", createCreatorRouter(requireAuth));
  router.use("/jackpots", createJackpotsRouter(requireAuth));
  router.use("/users", createFollowsRouter(requireAuth));
  router.use("/arenas", createArenaMessagesRouter(requireAuth));
  router.use("/clans", createClansRouter(requireAuth));
  router.use(
    "/referrals",
    createReferralsRouter(
      requireAuth,
      adminAuthMiddleware,
      paymentService,
      transactions,
      getPaymentConfig().referralRewardBps,
    ),
  );
  if (prisma) {
    router.use(
      createHostWhitelistRouter(prisma, requireAuth, adminAuthMiddleware),
    );
  }

  if (priceService) {
    router.use("/prices", createPricesRouter(priceService));
  }

  router.use("/datasets", createDatasetsRouter());

  if (deadLetterService && adminService) {
    router.use("/admin/dead-letters", createDeadLetterRouter(deadLetterService, adminService, adminAuthMiddleware));
  }

  return router;
}

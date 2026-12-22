import { Router } from "express";
import { z } from "zod";
import { asyncHandler } from "../middleware/validate";
import { withPrisma } from "../services/boundServices";
import { WindDownKeeper } from "../services/windDownKeeper";
import { auditLogMiddleware } from "../middleware/auditLog";
import type { AdminController } from "../controllers/admin.controller";
import type { RoundController } from "../controllers/round.controller";
import type { WebhookSubscriptionController } from "../controllers/webhookSubscription.controller";
import type { RequestHandler } from "express";

export function createAdminRouter(
  controller: AdminController,
  roundController: RoundController,
  webhookController: WebhookSubscriptionController,
  authMiddleware: RequestHandler,
): Router {
  const router = Router();

  const windDowns = withPrisma(WindDownKeeper)();

  // Automatically audit every admin route response
  router.use(auditLogMiddleware());

  // Token request: requires admin auth but no confirmation token
  router.post(
    "/tokens/request",
    authMiddleware,
    asyncHandler(controller.requestToken),
  );

  // Destructive operations: require admin auth + confirmation token
  router.post(
    "/transactions/:id/force-resolve",
    authMiddleware,
    asyncHandler(controller.forceResolveTransaction),
  );
  router.post(
    "/transactions/:id/resubmit",
    authMiddleware,
    asyncHandler(controller.resubmitTransaction),
  );
  router.post(
    "/pools/:id/reindex",
    authMiddleware,
    asyncHandler(controller.reindexPool),
  );
  router.post(
    "/reconciliation/run",
    authMiddleware,
    asyncHandler(controller.runReconciliation),
  );

  // Maintenance windows: scheduling/cancelling require a confirmation token
  // (they disable mutating traffic app-wide); listing is read-only.
  router.post(
    "/maintenance",
    authMiddleware,
    asyncHandler(controller.scheduleMaintenance),
  );
  router.delete(
    "/maintenance/:id",
    authMiddleware,
    asyncHandler(controller.cancelMaintenance),
  );
  router.get(
    "/maintenance",
    authMiddleware,
    asyncHandler(controller.listMaintenanceWindows),
  );

  // Arenas wound down after a vault, oracle or token was disabled (#1973).
  router.get(
    "/wind-downs",
    authMiddleware,
    asyncHandler(async (req, res) => {
      const { limit, cursor } = z
        .object({ limit: z.coerce.number().int().min(1).max(100).default(25), cursor: z.string().optional() })
        .parse(req.query);
      res.json(await windDowns.list(limit, cursor));
    }),
  );

  // Round management: admin-only
  router.post(
    "/rounds/:id/close",
    authMiddleware,
    asyncHandler(roundController.closeRound),
  );
  router.post(
    "/rounds/resolve",
    authMiddleware,
    asyncHandler(roundController.resolveRound),
  );

  // Read-only: requires admin auth
  router.get(
    "/audit-logs",
    authMiddleware,
    asyncHandler(controller.listAuditLogs),
  );

  // Webhook subscriptions: admin-only
  router.post(
    "/webhooks/subscriptions",
    authMiddleware,
    asyncHandler(webhookController.createSubscription),
  );
  router.get(
    "/webhooks/subscriptions/:subscriptionId/deliveries",
    authMiddleware,
    asyncHandler(webhookController.listDeliveryLogs),
  );
  router.post(
    "/webhooks/replay",
    authMiddleware,
    asyncHandler(webhookController.replayDelivery),
  );

  return router;
}

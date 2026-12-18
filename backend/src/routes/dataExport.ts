import { once } from "node:events";
import { Router } from "express";
import type { RequestHandler } from "express";
import { z } from "zod";
import { DataExportJobModel } from "../db/models/dataExportJob.model";
import { ErasureRequestModel } from "../db/models/erasureRequest.model";
import { asyncHandler } from "../middleware/validate";
import { DataExportError, toNdjson, type DataExportService } from "../services/dataExportService";
import { MONGO_USER_DATA, POSTGRES_USER_DATA } from "../services/userDataRegistry";
import { apiError } from "../utils/apiError";
import { logger } from "../utils/logger";

const ErasureRequestSchema = z.object({
  reason: z.enum(["user_request", "regulatory"]).default("user_request"),
  confirm: z.boolean().refine((v) => v === true, "Confirmation required"),
});

/**
 * Data export and right-to-erasure routes (#1739).
 *
 * GET    /api/users/me/data-export   — stream all user-linked data as NDJSON
 * GET    /api/users/me/data-export/status — recent exports and whether they completed
 * GET    /api/users/me/retention      — show the retention matrix
 * POST   /api/users/me/erasure        — submit an erasure request
 * GET    /api/users/me/erasure/status — check the status of an erasure request
 *
 * All routes require JWT auth — the user's own data only.
 */
export function createDataExportRouter(
  service: DataExportService,
  authMiddleware: RequestHandler,
): Router {
  const router = Router();

  router.use(authMiddleware);

  /**
   * Stream everything stored about the user. The last line is `complete`; if a
   * source fails the stream carries an `error` line instead and the connection
   * is broken, so a client cannot mistake it for a full export.
   */
  router.get(
    "/me/data-export",
    asyncHandler(async (req, res) => {
      const userId = req.user?.id;
      const walletAddress = req.user?.walletAddress;
      if (!userId || !walletAddress) throw apiError(401, "UNAUTHORIZED", "Unauthorized");

      const job = await DataExportJobModel.create({ userId });
      const finish = (outcome: Record<string, unknown>) =>
        DataExportJobModel.updateOne(
          { _id: job._id },
          { $set: { ...outcome, finishedAt: new Date() } },
        );
      try {
        for await (const line of service.exportUserData(userId, walletAddress)) {
          if (!res.headersSent) {
            res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
            res.setHeader("Content-Disposition", 'attachment; filename="data-export.ndjson"');
            res.setHeader("X-Export-Job-Id", String(job._id));
          }
          if (res.destroyed) throw new Error("Client disconnected");
          // Recorded first, so a client never holds a complete file for a running job.
          if (line.type === "complete") await finish({ status: "completed", counts: line.counts });
          if (!res.write(toNdjson(line))) {
            await Promise.race([once(res, "drain"), once(res, "close")]);
          }
        }
        res.end();
      } catch (err) {
        const section = err instanceof DataExportError ? err.section : null;
        logger.error({ err, jobId: String(job._id), section }, "data_export_failed");
        await finish({
          status: "failed",
          failedSection: section,
          error: err instanceof Error ? err.message : "Unknown error",
        }).catch((recordErr: unknown) => {
          logger.error({ err: recordErr, jobId: String(job._id) }, "data_export_failure_not_recorded");
        });
        if (!res.headersSent) throw err;
        res.write(toNdjson({ type: "error", message: "Export failed and is incomplete" }), () =>
          res.destroy(),
        );
      }
    }),
  );

  router.get(
    "/me/data-export/status",
    asyncHandler(async (req, res) => {
      const userId = req.user?.id;
      if (!userId) throw apiError(401, "UNAUTHORIZED", "Unauthorized");
      const jobs = await DataExportJobModel.find({ userId }).sort({ startedAt: -1 }).limit(10).lean();
      res.json({
        exports: jobs.map((job) => ({
          id: String(job._id),
          status: job.status,
          failedSection: job.failedSection,
          error: job.error,
          counts: job.counts,
          startedAt: job.startedAt.toISOString(),
          finishedAt: job.finishedAt?.toISOString() ?? null,
        })),
      });
    }),
  );

  /**
   * Show the retention matrix so the user understands what can and
   * cannot be erased before they submit a request.
   */
  router.get(
    "/me/retention",
    asyncHandler(async (_req, res) => {
      res.json({
        postgres: POSTGRES_USER_DATA,
        mongo: MONGO_USER_DATA,
        notErasable: "On-chain arena participation, payouts and eliminations are a public ledger.",
      });
    }),
  );

  /**
   * Submit a right-to-erasure request.
   *
   * This creates an ErasureRequest record. The actual erasure is executed
   * immediately if there are no blockers (pending payouts, etc.), or the
   * request is marked "blocked" with a human-readable reason.
   */
  router.post(
    "/me/erasure",
    asyncHandler(async (req, res) => {
      const userId = req.user?.id;
      const walletAddress = req.user?.walletAddress;
      if (!userId || !walletAddress) throw apiError(401, "UNAUTHORIZED", "Unauthorized");

      const parsed = ErasureRequestSchema.parse(req.body);

      // Check for existing pending erasure request
      const existing = await ErasureRequestModel.findOne({
        userId,
        status: { $in: ["pending", "in_progress"] },
      });
      if (existing) {
        throw apiError(409, "CONFLICT", "An erasure request is already in progress");
      }

      // Execute erasure immediately (no async job queue for simplicity —
      // the erasure is fast enough to run inline)
      const result = await service
        .executeErasure(userId, walletAddress)
        .catch(async (err: unknown) => {
          await ErasureRequestModel.create({
            userId,
            walletAddress,
            status: "failed",
            reason: parsed.reason,
            summary: "Erasure stopped part-way. It is safe to submit the request again.",
          });
          throw err;
        });

      let status: "completed" | "blocked";
      let summary: string | null;
      let blockedReason: string | null;

      if (result.blockers.length > 0) {
        status = "blocked";
        blockedReason = result.blockers.join("; ");
        summary = null;
      } else {
        status = "completed";
        blockedReason = null;
        summary = `Deleted: ${result.deleted.join(", ")}. Pseudonymized: ${result.pseudonymized.join(", ")}. Revoked: ${result.revoked.join(", ")}.`;
      }

      const erasureRequest = await ErasureRequestModel.create({
        userId,
        walletAddress,
        status,
        reason: parsed.reason,
        completedAt: status === "completed" ? new Date() : null,
        summary,
        blockedReason,
      });

      if (result.blockers.length > 0) {
        res.status(409).json({
          request: {
            id: String(erasureRequest._id),
            status,
            blockedReason,
            createdAt: erasureRequest.createdAt.toISOString(),
          },
        });
      } else {
        res.status(200).json({
          request: {
            id: String(erasureRequest._id),
            status,
            summary,
            deleted: result.deleted,
            pseudonymized: result.pseudonymized,
            revoked: result.revoked,
            createdAt: erasureRequest.createdAt.toISOString(),
          },
        });
      }
    }),
  );

  /**
   * Check the status of an erasure request.
   */
  router.get(
    "/me/erasure/status",
    asyncHandler(async (req, res) => {
      const userId = req.user?.id;
      if (!userId) throw apiError(401, "UNAUTHORIZED", "Unauthorized");

      const requests = await ErasureRequestModel
        .find({ userId })
        .sort({ requestedAt: -1 })
        .limit(10)
        .lean();

      res.json({
        requests: requests.map((r) => ({
          id: String(r._id),
          status: r.status,
          reason: r.reason,
          requestedAt: r.requestedAt.toISOString(),
          completedAt: r.completedAt?.toISOString() ?? null,
          summary: r.summary,
          blockedReason: r.blockedReason,
          createdAt: r.createdAt.toISOString(),
        })),
      });
    }),
  );

  return router;
}

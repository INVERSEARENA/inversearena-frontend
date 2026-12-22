import { logger } from "../utils/logger";
/**
 * Proof Bundle and Dispute Evidence Controller
 */

import type { Request, Response } from 'express';
import { PrismaClient } from '@prisma/client';
import { ProofService } from '../proof/proofService';
import { ProofStorageService } from '../proof/storage';
import type { Queue } from 'bullmq';
import type { ProofGenerationJob } from '../types/proof';

export class ProofController {
  private proofs: ProofService;
  private storage: ProofStorageService;

  constructor(
    private prisma: PrismaClient,
    private proofQueue?: Queue<ProofGenerationJob>
  ) {
    this.storage = new ProofStorageService();
    this.proofs = new ProofService(prisma, this.storage);
  }

  /** 202 for an artifact that is not cached yet and has been queued for generation. */
  private async respondQueued(
    res: Response,
    queue: Queue<ProofGenerationJob>,
    roundId: string
  ): Promise<void> {
    const jobId = await this.proofs.enqueue(queue, roundId, 'dispute');
    res.status(202).json({
      success: true,
      message: 'Proof generation queued',
      data: { jobId, roundId },
    });
  }

  /**
   * GET /api/rounds/:roundId/proof-bundle
   * 
   * Get proof bundle for a round (cached or generate)
   */
  async getProofBundle(req: Request, res: Response): Promise<void> {
    try {
      const roundId = String(req.params.roundId);

      const bundle = this.proofQueue
        ? await this.proofs.findBundle(roundId)
        : await this.proofs.getBundle(roundId);
      if (!bundle) return await this.respondQueued(res, this.proofQueue!, roundId);

      // Set immutable cache headers for settled rounds
      if (bundle.state === 'SETTLED') {
        res.set({
          'Cache-Control': 'public, max-age=31536000, immutable',
          'ETag': bundle.bundleHash,
          'Content-Type': 'application/json',
        });
      }

      res.json({
        success: true,
        data: bundle,
      });
    } catch (error: any) {
      logger.error('[ProofController] Error getting proof bundle:', error);
      res.status(500).json({
        success: false,
        error: error.message,
      });
    }
  }

  /**
   * GET /api/rounds/:roundId/dispute-evidence/:userId
   * 
   * Get dispute evidence for a player (cached or generate)
   */
  async getDisputeEvidence(req: Request, res: Response): Promise<void> {
    try {
      const roundId = String(req.params.roundId);
      const userId = String(req.params.userId);

      const evidence = this.proofQueue
        ? await this.proofs.findEvidence(roundId, userId)
        : await this.proofs.getEvidence(roundId, userId);
      if (!evidence) return await this.respondQueued(res, this.proofQueue!, roundId);

      // Set immutable cache headers for settled rounds
      if (evidence.roundState === 'SETTLED') {
        res.set({
          'Cache-Control': 'public, max-age=31536000, immutable',
          'ETag': evidence.evidenceHash,
          'Content-Type': 'application/json',
        });
      }

      res.json({
        success: true,
        data: evidence,
      });
    } catch (error: any) {
      logger.error('[ProofController] Error getting dispute evidence:', error);
      res.status(500).json({
        success: false,
        error: error.message,
      });
    }
  }

  /**
   * POST /api/rounds/:roundId/generate-proofs
   * 
   * Trigger async proof generation (admin only)
   */
  async triggerProofGeneration(req: Request, res: Response): Promise<void> {
    try {
      const roundId = String(req.params.roundId);

      // Verify round exists
      const round = await this.prisma.round.findUnique({
        where: { id: roundId },
      });

      if (!round) {
        res.status(404).json({
          success: false,
          error: 'Round not found',
        });
        return;
      }

      if (!this.proofQueue) {
        // Fallback: generate synchronously
        const { bundle, evidenceHashes } = await this.proofs.generateAll(roundId);

        res.json({
          success: true,
          message: 'Proofs generated synchronously',
          data: {
            bundleHash: bundle.bundleHash,
            evidenceCount: Object.keys(evidenceHashes).length,
          },
        });
        return;
      }

      const jobId = await this.proofs.enqueue(this.proofQueue, roundId, 'manual');

      res.json({
        success: true,
        message: 'Proof generation queued',
        data: {
          jobId,
          roundId,
        },
      });
    } catch (error: any) {
      logger.error('[ProofController] Error triggering proof generation:', error);
      res.status(500).json({
        success: false,
        error: error.message,
      });
    }
  }

  /**
   * DELETE /api/rounds/:roundId/proofs
   * 
   * Invalidate proofs for a round (for reorg/correction)
   */
  async invalidateProofs(req: Request, res: Response): Promise<void> {
    try {
      const roundId = String(req.params.roundId);

      await this.storage.invalidateRound(roundId);

      res.json({
        success: true,
        message: `Proofs invalidated for round ${roundId}`,
      });
    } catch (error: any) {
      logger.error('[ProofController] Error invalidating proofs:', error);
      res.status(500).json({
        success: false,
        error: error.message,
      });
    }
  }

  /**
   * GET /api/proof-stats
   * 
   * Get storage statistics
   */
  async getStats(req: Request, res: Response): Promise<void> {
    try {
      const stats = await this.storage.getStats();

      res.json({
        success: true,
        data: stats,
      });
    } catch (error: any) {
      logger.error('[ProofController] Error getting stats:', error);
      res.status(500).json({
        success: false,
        error: error.message,
      });
    }
  }
}

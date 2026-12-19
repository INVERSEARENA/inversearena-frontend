/**
 * Proof orchestration (#1940): load a settled round, build artifacts with the
 * pure core, persist them through the storage port. The API and the worker both
 * go through this class.
 */

import type { PrismaClient } from '@prisma/client';
import type { Queue } from 'bullmq';
import type { DisputeEvidence, ProofBundle, ProofGenerationJob } from '../types/proof';
import { buildProofBundle, evidenceBuilder, type SettledRound } from './core';
import { ProofStorageService, type ProofStore } from './storage';

/** Evidence writes in flight at once, so a large round cannot flood Redis. */
const STORE_CONCURRENCY = 50;

export class ProofService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly store: ProofStore = new ProofStorageService(),
  ) {}

  private async loadSettledRound(roundId: string): Promise<SettledRound> {
    const round = await this.prisma.round.findUnique({ where: { id: roundId } });
    if (!round) throw new Error(`Round ${roundId} not found`);
    if (round.state !== 'SETTLED' && round.state !== 'RESOLVED') {
      throw new Error(`Round ${roundId} not settled (state: ${round.state})`);
    }
    return round;
  }

  private async generateBundle(roundId: string): Promise<ProofBundle> {
    const bundle = buildProofBundle(await this.loadSettledRound(roundId), new Date());
    bundle.bundleHash = await this.store.storeProofBundle(bundle);
    return bundle;
  }

  async getBundle(roundId: string): Promise<ProofBundle> {
    return (await this.store.getProofBundle(roundId)) ?? this.generateBundle(roundId);
  }

  private async storeEvidence(evidence: DisputeEvidence): Promise<DisputeEvidence> {
    evidence.evidenceHash = await this.store.storeDisputeEvidence(evidence);
    return evidence;
  }

  async getEvidence(roundId: string, userId: string): Promise<DisputeEvidence> {
    const cached = await this.store.getDisputeEvidence(roundId, userId);
    if (cached) return cached;
    const bundle = await this.getBundle(roundId);
    return this.storeEvidence(evidenceBuilder(bundle)(userId, new Date()));
  }

  /** Regenerates the bundle and derives every player's evidence from that one load. */
  async generateAll(
    roundId: string,
  ): Promise<{ bundle: ProofBundle; evidenceHashes: Record<string, string> }> {
    const bundle = await this.generateBundle(roundId);
    const build = evidenceBuilder(bundle);
    const userIds = [...new Set(bundle.playerChoices.map((c) => c.userId))];
    const evidenceHashes: Record<string, string> = {};

    for (let from = 0; from < userIds.length; from += STORE_CONCURRENCY) {
      await Promise.all(
        userIds.slice(from, from + STORE_CONCURRENCY).map(async (userId) => {
          const evidence = await this.storeEvidence(build(userId, new Date()));
          evidenceHashes[userId] = evidence.evidenceHash;
        }),
      );
    }

    return { bundle, evidenceHashes };
  }

  /** Cached artifacts only — never generates the bundle. */
  findBundle(roundId: string): Promise<ProofBundle | null> {
    return this.store.getProofBundle(roundId);
  }

  async findEvidence(roundId: string, userId: string): Promise<DisputeEvidence | null> {
    const cached = await this.store.getDisputeEvidence(roundId, userId);
    if (cached) return cached;
    const bundle = await this.store.getProofBundle(roundId);
    return bundle ? this.storeEvidence(evidenceBuilder(bundle)(userId, new Date())) : null;
  }

  /**
   * Queues generation for a round. Concurrent requests share one job; it is
   * removed when finished so a later invalidation can queue the round again.
   */
  async enqueue(
    queue: Queue<ProofGenerationJob>,
    roundId: string,
    trigger: ProofGenerationJob['trigger'],
  ): Promise<string | undefined> {
    const round = await this.loadSettledRound(roundId);
    const job = await queue.add(
      'generate-proofs',
      {
        roundId,
        arenaId: round.arenaId,
        roundNumber: round.roundNumber,
        trigger,
        requestedAt: new Date(),
      },
      { jobId: `proof-${roundId}`, removeOnComplete: true, removeOnFail: true },
    );
    return job.id;
  }
}

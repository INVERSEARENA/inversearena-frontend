/**
 * Pure proof generation (#1940). The only place proof artifacts are built: no
 * I/O, no clock — callers pass the loaded round and the generation time, so the
 * same inputs always give byte-identical output.
 */

import { createHash } from 'crypto';
import type { DisputeEvidence, PayoutProof, PlayerChoiceProof, ProofBundle } from '../types/proof';
import type { ProofBundlePlayerChoice, RoundProofBundle } from '../types/round';
import { ROUND_PROOF_BUNDLE_VERSION } from '../types/round';

/**
 * Format of the content-addressed bundle and evidence artifacts. It is left out
 * of the content hash so version 1 hashes match those issued before the field
 * existed. (`RoundProofBundle` carries its own `version`.)
 */
export const PROOF_ARTIFACT_FORMAT_VERSION = 1;

const sha256 = (data: string): string => createHash('sha256').update(data).digest('hex');

/** Deterministic JSON: object keys sorted recursively, array order preserved. */
function canonicalStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalStringify).join(',')}]`;
  const record = value as Record<string, unknown>;
  const entries = Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalStringify(record[key])}`);
  return `{${entries.join(',')}}`;
}

/**
 * Content address of a stored artifact. The key-list replacer (which also
 * filters nested objects) is the established format-1 hash; changing it needs a
 * new PROOF_ARTIFACT_FORMAT_VERSION.
 */
export function hashArtifact(artifact: ProofBundle | DisputeEvidence): string {
  const { formatVersion: _excluded, ...hashed } = artifact;
  return sha256(JSON.stringify(hashed, Object.keys(hashed).sort()));
}

export interface RoundProofSource {
  id: string;
  arenaId: string;
  roundNumber: number;
  playerChoices: ReadonlyArray<{ userId: string; choice: string }>;
  allActivePlayerIds: readonly string[];
  eliminatedPlayers: readonly string[];
}

/** The verifiable round outcome proof (#1394). O(n log n) in the player count. */
export function buildRoundProof(
  round: RoundProofSource,
  network: RoundProofBundle['network'],
  generatedAt: Date,
): RoundProofBundle {
  const allActivePlayerIds = [...new Set(round.allActivePlayerIds)].sort();
  const active = new Set(allActivePlayerIds);
  const eliminated = new Set(round.eliminatedPlayers);

  // Revealed choices only; non-revealers stay in `allActivePlayerIds`.
  const playerChoices = round.playerChoices
    .filter(
      (entry): entry is ProofBundlePlayerChoice =>
        ['heads', 'tails', 'option3'].includes(entry.choice) && active.has(entry.userId),
    )
    .map(({ userId, choice }) => ({ userId, choice }))
    .sort((a, b) => a.userId.localeCompare(b.userId));

  const tally = { heads: 0, tails: 0, option3: 0 };
  for (const { choice } of playerChoices) tally[choice] += 1;

  const unsigned: Omit<RoundProofBundle, 'checksum'> = {
    version: ROUND_PROOF_BUNDLE_VERSION,
    roundId: round.id,
    arenaId: round.arenaId,
    roundNumber: round.roundNumber,
    network,
    playerChoices,
    allActivePlayerIds,
    tally,
    eliminatedPlayers: [...eliminated].sort(),
    survivors: allActivePlayerIds.filter((userId) => !eliminated.has(userId)),
    generatedAt: generatedAt.toISOString(),
  };

  return { ...unsigned, checksum: sha256(canonicalStringify(unsigned)) };
}

/** A settled round as loaded from the database. */
export interface SettledRound {
  id: string;
  arenaId: string;
  roundNumber: number;
  state: string;
  createdAt: Date;
  updatedAt: Date;
  metadata: unknown;
}

interface SettledRoundMetadata {
  playerChoices?: Array<{ userId: string; choice: string; stake: number; timestamp?: string }>;
  resolution?: {
    eliminatedPlayers?: string[];
    payouts?: Array<{ userId: string; amount: number; transactionHash?: string }>;
    poolBalances?: Record<string, number>;
  };
  oracleYield?: number;
  randomSeed?: string;
  blockHeight?: number;
}

/** Levels are built once (O(n)); each player's path is read off them (O(n log n) total). */
function buildMerkleTree(choices: readonly PlayerChoiceProof[]) {
  const merkleProofs: Record<string, string[]> = {};
  if (choices.length === 0) return { merkleRoot: '', merkleProofs };

  const levels: string[][] = [choices.map((c) => c.choiceHash)];
  for (let level = levels[0]!; level.length > 1; level = levels[levels.length - 1]!) {
    const parents: string[] = [];
    for (let i = 0; i < level.length; i += 2) {
      parents.push(sha256(level[i]! + (level[i + 1] ?? level[i]!)));
    }
    levels.push(parents);
  }

  choices.forEach((choice, index) => {
    const path: string[] = [];
    for (let depth = 0, i = index; depth < levels.length - 1; depth++, i >>= 1) {
      const sibling = levels[depth]![i ^ 1];
      if (sibling !== undefined) path.push(sibling);
    }
    merkleProofs[choice.userId] = path;
  });

  return { merkleRoot: levels[levels.length - 1]![0]!, merkleProofs };
}

/** The content-addressed round artifact (#1775), with `bundleHash` still empty. */
export function buildProofBundle(round: SettledRound, generatedAt: Date): ProofBundle {
  const metadata = (round.metadata ?? {}) as SettledRoundMetadata;

  const playerChoices: PlayerChoiceProof[] = (metadata.playerChoices ?? []).map((pc) => ({
    userId: pc.userId,
    choice: pc.choice,
    stake: pc.stake,
    timestamp: new Date(pc.timestamp || round.createdAt),
    choiceHash: sha256(`${pc.userId}:${pc.choice}:${pc.stake}`),
  }));

  const payouts: PayoutProof[] = (metadata.resolution?.payouts ?? []).map((p) => ({
    userId: p.userId,
    amount: p.amount,
    reason: 'WIN',
    transactionHash: p.transactionHash,
  }));

  const { merkleRoot, merkleProofs } = buildMerkleTree(playerChoices);

  return {
    roundId: round.id,
    arenaId: round.arenaId,
    roundNumber: round.roundNumber,
    bundleHash: '',
    generatedAt,
    state: round.state,
    playerChoices,
    oracleYield: metadata.oracleYield || 0,
    randomSeed: metadata.randomSeed || '',
    resolution: {
      eliminatedPlayers: metadata.resolution?.eliminatedPlayers ?? [],
      payouts,
      poolBalances: metadata.resolution?.poolBalances ?? {},
    },
    merkleRoot,
    merkleProofs,
    blockHeight: metadata.blockHeight,
    timestamp: round.updatedAt,
    formatVersion: PROOF_ARTIFACT_FORMAT_VERSION,
  };
}

/** First entry per user, so per-player lookups are O(1). */
function byUser<T extends { userId: string }>(entries: readonly T[]): Map<string, T> {
  const map = new Map<string, T>();
  for (const entry of entries) if (!map.has(entry.userId)) map.set(entry.userId, entry);
  return map;
}

/**
 * Indexes one bundle and returns a builder of per-player evidence: O(n) once,
 * then O(1) per player. `evidenceHash` is left empty for the caller to fill.
 */
export function evidenceBuilder(bundle: ProofBundle) {
  const choices = byUser(bundle.playerChoices);
  const payouts = byUser(bundle.resolution.payouts);
  const eliminated = new Set(bundle.resolution.eliminatedPlayers);

  return (userId: string, generatedAt: Date): DisputeEvidence => {
    const playerChoice = choices.get(userId);
    if (!playerChoice) throw new Error(`Player ${userId} not found in round ${bundle.roundId}`);

    return {
      roundId: bundle.roundId,
      userId,
      evidenceHash: '',
      generatedAt,
      playerChoice,
      wasEliminated: eliminated.has(userId),
      payout: payouts.get(userId),
      merkleProof: bundle.merkleProofs[userId] ?? [],
      merkleRoot: bundle.merkleRoot,
      roundState: bundle.state,
      oracleYield: bundle.oracleYield,
      totalPlayers: bundle.playerChoices.length,
      eliminatedCount: bundle.resolution.eliminatedPlayers.length,
      formatVersion: PROOF_ARTIFACT_FORMAT_VERSION,
    };
  };
}

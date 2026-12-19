import { PrismaClient } from '@prisma/client';
import { Contract, Keypair, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { StellarRpcGateway } from "../../../frontend/src/shared/lib/stellar/stellarRpcGateway";
import { setSorobanSpanLedger, withSorobanRpcSpan } from "../utils/sorobanTracing";

import { RoundRepository } from '../repositories/roundRepository';
import { RoundYieldMaterializer } from './arenaYieldService';
import {
  IdempotentCommandRepository,
  type IdempotentCommandAction,
} from '../repositories/idempotentCommandRepository';
import type {
  RoundInput,
  RoundMetadata,
  RoundResolution,
  CommitReceipt,
  Payout,
} from '../types/round';
import { RoundState } from '../types/round';
import {
  arenaStateTransitionsTotal,
  playersEliminatedTotal,
  refreshArenaMetrics,
  roundResolutionsTotal,
  roundResolutionDuration,
  commitReceiptLookupsTotal,
  commitReceiptLookupDuration,
  lifecycleCommandOutcomeTotal,
  lifecycleCommandDurationSeconds,
} from '../utils/metrics';
import { invalidateArenaStats, invalidateRound } from '../cache/cacheService';
import { getChainReaders, type ChainReaders } from './chain';
import { NotificationPreferencesService } from './notificationPreferencesService';
import { PushService } from './pushService';
import { getEmailRuntime } from './email/emailRuntime';
import { logger } from '../utils/logger';
import { getStellarConfig, type StellarConfig } from '../config/stellarConfig';
import { buildRoundResolution } from '../domain/roundResolution';
import { contextLogger, maskWalletAddress } from '../utils/logger';
import { OracleFreshnessService, StaleOracleDataError, type OracleReading } from './oracleFreshnessService';
import { env } from "../config/env";

export interface OnChainRoundState {
  roundId: string;
  oracleYield: bigint;
  isFinalized: boolean;
  eliminated?: bigint;
  survivors?: bigint;
}

// TODO(#1508): derive authoritative phase from contract + signature time.
export const PHASE_PRECONDITION = "preflight:phase-check";

export interface OnChainReader {
  getRoundState(contractId: string, round: number): Promise<OnChainRoundState>;
  /** Returns wallet addresses of players still active after the latest resolve_round. */
  getActivePlayers(contractId: string): Promise<string[]>;
  /** Returns the single on-chain winner address once the game is finished, or null. */
  getWinner(contractId: string): Promise<string | null>;
  /** #1512: the oracle contract this arena instance reads its yield rate from. */
  getOracleContract(arenaContractId: string): Promise<string>;
  /** #1512: the oracle's rate + observation provenance, or null if unavailable. */
  getOracleReading(oracleContractId: string): Promise<OracleReading | null>;
}

export class NoOpOnChainReader implements OnChainReader {
  async getRoundState(_contractId: string, round: number): Promise<OnChainRoundState> {
    return { roundId: String(round), oracleYield: 0n, isFinalized: false };
  }
  async getActivePlayers(_contractId: string): Promise<string[]> {
    return [];
  }
  async getWinner(_contractId: string): Promise<string | null> {
    return null;
  }
  async getOracleContract(_arenaContractId: string): Promise<string> {
    return '';
  }
  async getOracleReading(_oracleContractId: string): Promise<OracleReading | null> {
    return null;
  }
}

/** Production implementation backed by the Soroban simulation helpers. */
export class SorobanOnChainReader implements OnChainReader {
  constructor(private readonly chain: Pick<ChainReaders, 'arena' | 'oracle'> = getChainReaders()) {}

  async getRoundState(contractId: string, round: number): Promise<OnChainRoundState> {
    const result = await this.chain.arena.getRoundResult(contractId, round);
    if (!result) return { roundId: String(round), oracleYield: 0n, isFinalized: false };
    return {
      roundId: String(round),
      oracleYield: result.yieldSnapshot,
      isFinalized: true,
      eliminated: result.eliminated,
      survivors: result.survivors,
    };
  }
  async getActivePlayers(contractId: string): Promise<string[]> {
    return this.chain.arena.getActivePlayerIds(contractId);
  }
  async getWinner(contractId: string): Promise<string | null> {
    return this.chain.arena.getWinner(contractId);
  }
  async getOracleContract(arenaContractId: string): Promise<string> {
    return this.chain.arena.getOracleContract(arenaContractId);
  }
  async getOracleReading(oracleContractId: string): Promise<OracleReading | null> {
    return this.chain.oracle.getOracleReading(oracleContractId);
  }
}

/**
 * Raised when an idempotency key is already claimed by a request that is
 * still genuinely in flight (not stale). Distinct from a generic Error so
 * the controller can map it to 409 rather than string-matching on the
 * message like it does for the underlying state-guard errors.
 */
export class IdempotencyConflictError extends Error {
  readonly status = 409;
  readonly code = 'IDEMPOTENCY_KEY_IN_PROGRESS';

  constructor(idempotencyKey: string) {
    super(`A request with idempotency key ${idempotencyKey} is already in progress`);
    this.name = 'IdempotencyConflictError';
  }
}

// A claim older than this is treated as abandoned (process crash, restart
// during work) rather than a genuinely concurrent request, and may be
// released so a retry can proceed. Comfortably longer than
// submitOnChainResolve's worst realistic case (roundConfirmMaxPolls *
// ~30s cap), so a slow-but-alive resolution is never mistaken for a dead
// one.
const STALE_CLAIM_MS = 10 * 60 * 1000;

export class RoundService {
  private roundRepo: RoundRepository;
  private onChainReader: OnChainReader;
  private oracleFreshnessService: OracleFreshnessService;
  private explicitStellarConfig: StellarConfig | undefined;
  private resolvedStellarConfig: StellarConfig | undefined;
  private idempotentCommands: IdempotentCommandRepository;

  private pushService: PushService | null = null;

  constructor(
    private prisma: PrismaClient,
    stellarConfig?: StellarConfig,
    onChainReader?: OnChainReader,
    private stellarRpcGateway: StellarRpcGateway = new StellarRpcGateway(),
    pushService?: PushService,
  ) {
    this.roundRepo = new RoundRepository(prisma);
    this.onChainReader = onChainReader ?? new SorobanOnChainReader();
    // The freshness service only needs `getOracleReading`, which
    // `OnChainReader` already exposes — no separate wiring.
    this.oracleFreshnessService = new OracleFreshnessService(this.onChainReader);
    this.explicitStellarConfig = stellarConfig;
    this.idempotentCommands = new IdempotentCommandRepository(prisma);
    if (pushService) this.pushService = pushService;
  }


  /**
   * Best-effort Web Push fan-out after a round resolves (#1571): alerts the
   * round's players that the next commit window is opening. Never throws —
   * resolution must not fail because push is unconfigured or unreachable.
   */
  private async notifyRoundResolved(
    arenaId: string,
    roundNumber: number,
    userIds: string[],
  ): Promise<void> {
    try {
      if (!this.pushService) {
        if (!env.VAPID_PUBLIC_KEY) return;
        this.pushService = new PushService(
          this.prisma,
          new NotificationPreferencesService(this.prisma),
        );
      }
      await this.pushService.scheduleRoundPhasePushes({
        arenaId,
        roundNumber,
        type: "round-started",
        message: {
          title: "Round resolved",
          body: `Round ${roundNumber} resolved — the next commit window is opening.`,
          url: `/arena/${arenaId}`,
          tag: `arena-${arenaId}-round-${roundNumber}-started`,
        },
        userIds,
      });
    } catch {
      // Push is advisory; resolution already succeeded.
    }
  }

  /** Best-effort email to the winner that the prize can be claimed (#1896). Never throws. */
  private async notifyWinner(arenaId: string, winner: string): Promise<void> {
    try {
      await getEmailRuntime(this.prisma)?.notifier.payoutReady(arenaId, winner);
    } catch (err) {
      logger.warn({ arenaId, err }, 'Payout-ready email could not be queued');
    }
  }

  /**
   * Resolved lazily (on first access), not eagerly in the constructor.
   *
   * getStellarConfig() throws outside NODE_ENV=test unless
   * SOROBAN_RPC_URL/STELLAR_NETWORK_PASSPHRASE are set, but not every
   * RoundService consumer needs on-chain config — getCommitStatus (#1383)
   * is a pure Postgres read and performs no Soroban RPC calls at all.
   * Constructing a RoundService (e.g. in createArenasRouter, or in a
   * lightweight route test that mounts the router directly) must not
   * require Stellar config to be present; only the on-chain resolve path
   * (submitOnChainResolve) actually needs it, and that's where this getter
   * is used.
   */
  private get stellarConfig(): StellarConfig {
    if (!this.resolvedStellarConfig) {
      this.resolvedStellarConfig = this.explicitStellarConfig ?? getStellarConfig();
    }
    return this.resolvedStellarConfig;

  }

  /**
   * Build, sign, submit, and confirm a resolve_round call on the arena contract.
   * Returns the on-chain round number on success.
   */
  private async submitOnChainResolve(
    contractId: string,
    roundNumber: number,
  ): Promise<number> {
    const signerSecret = env.ARENA_ADMIN_SECRET;

    if (!signerSecret) {
      throw new Error("ARENA_ADMIN_SECRET is not configured. Cannot submit on-chain resolve_round.");
    }

    const server = this.stellarRpcGateway.rpcServer;
    const signer = Keypair.fromSecret(signerSecret);
    const sourceAccount = await this.stellarRpcGateway.getAccount(signer.publicKey(), "RoundService.submitOnChainResolve");
    const contract = new Contract(contractId);

    const tx = new TransactionBuilder(sourceAccount, {
      fee: "100",
      networkPassphrase: this.stellarConfig.networkPassphrase,
    })
      .addOperation(contract.call("resolve_round", xdr.ScVal.scvU32(roundNumber)))
      .setTimeout(60)
      .build();

    const simulated = await withSorobanRpcSpan(
      { method: "simulateTransaction", contractId, fn: "resolve_round" },
      async (span) => {
        const res = await this.stellarRpcGateway.simulateTransaction(tx);
        if ("latestLedger" in res) setSorobanSpanLedger(span, res.latestLedger);
        return res;
      },
    );
    if (simulated.error) {
      throw new Error(`resolve_round simulation failed: ${simulated.error}`);
    }
    if (!("result" in simulated)) {
      throw new Error("resolve_round simulation returned no result");
    }

    const prepared = TransactionBuilder.fromXDR(xdr.Transaction.toXDR(tx), this.stellarConfig.networkPassphrase).build();
    prepared.sign(signer);

    const sendResult = await withSorobanRpcSpan(
      { method: "sendTransaction", contractId, fn: "resolve_round" },
      async (span) => {
        const res = await this.stellarRpcGateway.sendTransaction(prepared);
        if ("latestLedger" in res) setSorobanSpanLedger(span, res.latestLedger);
        return res;
      },
    );
    if (sendResult.status === "PENDING" || sendResult.status === "DUPLICATE") {
      const hash = sendResult.hash;
      const maxPolls = this.stellarConfig.roundConfirmMaxPolls;
      const basePollMs = this.stellarConfig.roundConfirmPollMs;
      const start = Date.now();

      for (let attempt = 0; attempt < maxPolls; attempt++) {
        // Exponential backoff with ±10 % jitter, capped at 30 s.
        const delay = Math.min(
          basePollMs * Math.pow(1.5, attempt) * (0.9 + Math.random() * 0.2),
          30_000,
        );
        await new Promise((resolve) => setTimeout(resolve, delay));

        const elapsed = Date.now() - start;
        const status = await withSorobanRpcSpan(
          { method: "getTransaction", contractId, fn: "resolve_round" },
          async (span) => {
            const res = await this.stellarRpcGateway.getTransaction(hash);
            if ("ledger" in res) setSorobanSpanLedger(span, res.ledger);
            return res;
          },
        );

        console.info(
          `[roundService] resolve_round poll attempt=${attempt + 1}/${maxPolls} ` +
          `status=${status.status} elapsed=${elapsed}ms hash=${hash}`,
        );

        if (status.status === "SUCCESS") {
          return roundNumber;
        }
        if (status.status === "FAILED") {
          throw new Error(`resolve_round transaction failed: hash=${hash}`);
        }
      }
      throw new Error(
        `resolve_round transaction timed out after ${maxPolls} polls: hash=${hash}`,
      );
    }
    throw new Error(`resolve_round send failed: ${sendResult.status}`);
  }

  /**
   * Run `action` exactly once per idempotencyKey, ahead of any side effect
   * the action performs (#1386). Three outcomes:
   *  - No prior row for this key: claim it, run the action, record the
   *    outcome, return the fresh result ("executed").
   *  - A prior COMPLETED row: return its stored result without running the
   *    action again ("replayed") — a genuine duplicate delivery.
   *  - A prior FAILED row, or an IN_PROGRESS row stale enough to be
   *    abandoned: release it and retry ("retried_after_failure") — a
   *    legitimate retry of a request that never completed must still be
   *    allowed to proceed (#1344's retryability guarantee), so this is
   *    deliberately NOT rejected the way a fresh IN_PROGRESS conflict is.
   *  - A prior IN_PROGRESS row that is still fresh: reject with
   *    IdempotencyConflictError — a genuinely concurrent request with the
   *    same key, not a retry.
   */
  private async runIdempotentCommand<T>(
    idempotencyKey: string,
    action: IdempotentCommandAction,
    roundId: string,
    run: () => Promise<T>,
  ): Promise<T> {
    const claimed = await this.idempotentCommands.tryClaim(idempotencyKey, action, roundId);

    if (claimed) {
      return this.executeAndRecord(idempotencyKey, action, run);
    }

    // The key already exists — decide how to respond based on its current
    // status rather than recursing back into tryClaim, which would just
    // fail again for the same reason.
    const existing = await this.idempotentCommands.findByKey(idempotencyKey);
    if (!existing) {
      // The row we just failed to claim was deleted between tryClaim and
      // this read (vanishingly unlikely). One retry is enough — if it
      // still can't claim, something else is racing this exact key
      // unusually fast, which the conflict path below handles safely.
      const reclaimed = await this.idempotentCommands.tryClaim(idempotencyKey, action, roundId);
      if (reclaimed) return this.executeAndRecord(idempotencyKey, action, run);
      lifecycleCommandOutcomeTotal.inc({ action, outcome: 'conflict' });
      throw new IdempotencyConflictError(idempotencyKey);
    }

    if (existing.status === 'completed') {
      lifecycleCommandOutcomeTotal.inc({ action, outcome: 'replayed' });
      contextLogger().info({ idempotencyKey, action, roundId }, 'Replaying completed lifecycle command');
      return existing.result as T;
    }

    const ageMs = Date.now() - existing.updatedAt.getTime();
    const isStaleInProgress = existing.status === 'in_progress' && ageMs >= STALE_CLAIM_MS;

    if (existing.status === 'failed' || isStaleInProgress) {
      const reclaimed = await this.idempotentCommands.reclaimForRetry(
        idempotencyKey,
        existing.status === 'failed' ? 'failed' : 'in_progress',
        STALE_CLAIM_MS,
      );

      if (!reclaimed) {
        // A concurrent caller reclaimed this same retry first — this
        // caller is now the duplicate of THAT retry, not the original
        // owner. Reject rather than run a second concurrent execution.
        lifecycleCommandOutcomeTotal.inc({ action, outcome: 'conflict' });
        throw new IdempotencyConflictError(idempotencyKey);
      }

      lifecycleCommandOutcomeTotal.inc({ action, outcome: 'retried_after_failure' });
      contextLogger().info(
        { idempotencyKey, action, roundId, priorStatus: existing.status },
        'Retrying lifecycle command after a prior failure or abandoned attempt',
      );
      return this.executeAndRecord(idempotencyKey, action, run);
    }

    lifecycleCommandOutcomeTotal.inc({ action, outcome: 'conflict' });
    throw new IdempotencyConflictError(idempotencyKey);
  }

  private async executeAndRecord<T>(
    idempotencyKey: string,
    action: IdempotentCommandAction,
    run: () => Promise<T>,
  ): Promise<T> {
    const start = Date.now();
    try {
      const result = await run();
      await this.idempotentCommands.markCompleted(idempotencyKey, result);
      lifecycleCommandOutcomeTotal.inc({ action, outcome: 'executed' });
      lifecycleCommandDurationSeconds.observe({ action }, (Date.now() - start) / 1000);
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Lifecycle command failed';
      await this.idempotentCommands.markFailed(idempotencyKey, message);
      lifecycleCommandDurationSeconds.observe({ action }, (Date.now() - start) / 1000);
      throw error;
    }
  }

  async resolveRoundIdempotent(idempotencyKey: string, input: RoundInput): Promise<RoundResolution> {
    return this.runIdempotentCommand(idempotencyKey, 'resolve_round', input.roundId, () =>
      this.resolveRound(input),
    );
  }

  async closeRoundIdempotent(idempotencyKey: string, roundId: string): Promise<{ state: RoundState }> {
    return this.runIdempotentCommand(idempotencyKey, 'close_round', roundId, () => this.closeRound(roundId));
  }

  async resolveRound(input: RoundInput): Promise<RoundResolution> {
    const start = Date.now();

    try {
      const round = await this.roundRepo.findById(input.roundId);
      if (!round) throw new Error('Round not found');
      if (round.state !== RoundState.OPEN && round.state !== RoundState.CLOSED) {
        throw new Error(`Round already in state: ${round.state}`);
      }

      // ── #1512: reject resolution against stale oracle data ───────────────
      // `input.oracleYield` is caller-supplied and feeds this round's actual
      // settlement math (buildRoundResolution/computeSettlementBreakdown)
      // with no independent re-verification of its own — the on-chain
      // contract's own resolve_round has its own freshness guard (#1512,
      // contract/arena/src/lib.rs), but that only protects the on-chain
      // rate snapshot, not this backend's off-chain payout computation.
      // Unavailable (oracle unreachable, or predates freshness metadata)
      // does not block — see OracleFreshnessService.assertFresh's doc
      // comment — only a reading known to be stale does.
      const oracleContractId = await this.onChainReader.getOracleContract(input.arenaContractId);
      await this.oracleFreshnessService.assertFresh(oracleContractId, 'resolve_round');

      // Submit on-chain resolve_round BEFORE computing eliminations so that
      // the contract's authoritative state is available to read back via
      // get_players. If this fails the DB is untouched, preventing desync.
      await this.submitOnChainResolve(input.arenaContractId, round.roundNumber);

      // ── #1098: derive eliminations from on-chain PlayerState.active ──────
      // The Soroban contract is the single source of truth for the
      // minority-wins elimination logic. Reading get_players() after
      // resolve_round is confirmed eliminates any risk of TypeScript
      // re-implementation diverging from on-chain behaviour (tie-breaking,
      // no-submission handling, etc.).
      const activePlayerIds = await this.onChainReader.getActivePlayers(input.arenaContractId);
      const onChainWinner = await this.onChainReader.getWinner(input.arenaContractId);
      const result = buildRoundResolution(input, activePlayerIds, onChainWinner);
      const metadata: RoundMetadata = {
        playerChoices: input.playerChoices,
        oracleYield: input.oracleYield,
        randomSeed: input.randomSeed,
        resolution: result,
        // #1394: persisted verbatim (not re-derived later) so the proof
        // bundle can distinguish non-revealers from "never existed" — see
        // RoundProofBundleService and docs/round-outcome-proof-bundle.md.
        allActivePlayerIds: input.allActivePlayerIds,
      };

      await this.roundRepo.resolveAtomically(
        input.roundId,
        RoundState.RESOLVED,
        result,
        metadata
      );

      // #1978: keep the materialized yield series in step with this round.
      // Best-effort like the cache work below; the backfill script rebuilds
      // an arena if this ever fails.
      await new RoundYieldMaterializer(this.prisma)
        .materializeFrom(round.arenaId, round.roundNumber)
        .catch((err) => logger.warn({ arenaId: round.arenaId, err }, 'Round yield materialization failed'));

      arenaStateTransitionsTotal.inc({
        from_state: round.state,
        to_state: RoundState.RESOLVED,
      });
      playersEliminatedTotal.inc(result.eliminatedPlayers.length);
      await refreshArenaMetrics(this.prisma);

      // Drop the now-stale arena stats cache so watchers see the resolved round
      // immediately rather than after the TTL. Best-effort — a Redis outage
      // must not fail an otherwise-successful resolution.
      await invalidateArenaStats(round.arenaId).catch(() => {});
      await invalidateRound(round.id).catch(() => {});

      // Best-effort round phase push fan-out (#1571); never fails resolution.
      void this.notifyRoundResolved(round.arenaId, round.roundNumber, input.allActivePlayerIds).catch(() => {});

      if (onChainWinner) void this.notifyWinner(round.arenaId, onChainWinner);

      const duration = (Date.now() - start) / 1000;
      roundResolutionDuration.observe(duration);
      roundResolutionsTotal.inc({ status: 'success' });

      return result;
    } catch (error) {
      const duration = (Date.now() - start) / 1000;
      roundResolutionDuration.observe(duration);
      roundResolutionsTotal.inc({ status: 'error' });
      throw error;
    }
  }

  /**
   * Round-scoped commit receipt status (#1383).
   *
   * Answers "what is the status of my submit_commitment for this round?"
   * purely from data the backend already has — Round.state and the
   * resolved round's playerChoices. See backend/docs/COMMIT_RECEIPT_DESIGN.md
   * for the full state-machine rationale, including why `pending` cannot
   * currently distinguish "never submitted" from "submitted but not yet
   * indexed" (the backend does not index submit_commitment events).
   *
   * This method performs no on-chain reads — it is a read over Postgres
   * only — so it has no OnChainReadError-style failure mode; a thrown error
   * here is always an infrastructure failure (DB) and propagates to the
   * caller's asyncHandler/errorHandler as a 500, same as any other route.
   */
  async getCommitStatus(
    arenaId: string,
    roundNumber: number,
    walletAddress: string,
  ): Promise<CommitReceipt> {
    const start = Date.now();
    const log = contextLogger();
    const asOf = new Date().toISOString();

    try {
      const round = await this.roundRepo.findByArenaAndNumber(arenaId, roundNumber);

      if (!round) {
        const receipt: CommitReceipt = {
          arenaId,
          roundNumber,
          walletAddress,
          status: 'missing',
          reason: 'ROUND_NOT_FOUND',
          asOf,
        };
        this.recordCommitStatusOutcome(receipt, start, log, walletAddress);
        return receipt;
      }

      const user = await this.prisma.user.findUnique({ where: { walletAddress } });
      const playerChoice = user
        ? round.playerChoices.find((choice) => choice.userId === user.id)
        : undefined;

      let receipt: CommitReceipt;

      if (playerChoice) {
        // Accepted: duplicate delivery is naturally idempotent here —
        // playerChoices is looked up with .find (first match), so even if
        // a caller somehow produced two entries for the same userId this
        // still reports a single, clean "accepted" rather than erroring or
        // double-reporting.
        const revealedChoice =
          playerChoice.choice === 'heads' || playerChoice.choice === 'tails' || playerChoice.choice === 'option3'
            ? playerChoice.choice
            : undefined;
        receipt = {
          arenaId,
          roundNumber,
          walletAddress,
          status: 'accepted',
          // Spread rather than assign `choice: undefined` directly — the
          // CommitReceipt type has exactOptionalPropertyTypes: true, so the
          // key must be omitted entirely when there's no valid choice, not
          // present-with-undefined.
          ...(revealedChoice !== undefined ? { choice: revealedChoice } : {}),
          asOf,
        };
      } else if (round.state === RoundState.RESOLVED || round.state === RoundState.SETTLED) {
        // Round is done and this player has no recorded choice. We cannot
        // tell "never committed" apart from "committed but missing from the
        // resolution input" — `missing` is the more honest label than
        // `expired`, which would imply positive evidence of a closed
        // window we don't actually have for a resolved round.
        receipt = {
          arenaId,
          roundNumber,
          walletAddress,
          status: 'missing',
          reason: 'NO_COMMIT_RECORDED',
          asOf,
        };
      } else if (round.state === RoundState.CLOSED) {
        receipt = { arenaId, roundNumber, walletAddress, status: 'expired', asOf };
      } else {
        // OPEN (or any future state defaulted to OPEN by parseState) with
        // no recorded choice yet: the window is still open from the
        // backend's point of view.
        receipt = { arenaId, roundNumber, walletAddress, status: 'pending', asOf };
      }

      this.recordCommitStatusOutcome(receipt, start, log, walletAddress);
      return receipt;
    } catch (error) {
      const duration = (Date.now() - start) / 1000;
      commitReceiptLookupDuration.observe(duration);
      commitReceiptLookupsTotal.inc({ status: 'error', outcome: 'failure' });
      log.error(
        {
          arenaId,
          roundNumber,
          walletAddress: maskWalletAddress(walletAddress),
          err: error,
          durationMs: Date.now() - start,
        },
        'commit-status lookup failed',
      );
      throw error;
    }
  }

  private recordCommitStatusOutcome(
    receipt: CommitReceipt,
    start: number,
    log: ReturnType<typeof contextLogger>,
    walletAddress: string,
  ): void {
    const duration = (Date.now() - start) / 1000;
    commitReceiptLookupDuration.observe(duration);
    commitReceiptLookupsTotal.inc({ status: receipt.status, outcome: 'success' });
    log.info(
      {
        arenaId: receipt.arenaId,
        roundNumber: receipt.roundNumber,
        walletAddress: maskWalletAddress(walletAddress),
        status: receipt.status,
        reason: receipt.reason,
        durationMs: Date.now() - start,
      },
      'commit-status lookup',
    );
  }

  async closeRound(roundId: string): Promise<{ state: RoundState }> {
    const round = await this.roundRepo.findById(roundId);
    if (!round) throw new Error(`Round ${roundId} not found`);
    if (round.state !== RoundState.OPEN) {
      throw new Error(`Round is not OPEN (current state: ${round.state})`);
    }
    // Conditional UPDATE (#1386) — closes the same TOCTOU race
    // resolveAtomically already guards against for resolveRound.
    await this.roundRepo.closeAtomically(roundId, RoundState.OPEN, RoundState.CLOSED);
    arenaStateTransitionsTotal.inc({ from_state: RoundState.OPEN, to_state: RoundState.CLOSED });
    return { state: RoundState.CLOSED };
  }

}

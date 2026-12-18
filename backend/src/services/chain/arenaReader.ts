/** Reads of the arena contract, and of the vault yield shown beside it (#1930). */

import { Address, nativeToScVal } from "@stellar/stellar-sdk";
import type { OnChainReadResult } from "../../types/onChainRead";
import { readArenaHotStateOrSimulate } from "../ledgerEntryReader";
import { decodePlayerStatus, type OnChainPlayerStatus } from "../playerStatus";
import type { ArenaProjectionEvent } from "../projection/arenaEventTypes";
import { toArenaProjectionEvent } from "./arenaEventDecoder";
import { OnChainReadError, readFailureCause, type ContractViewClient } from "./contractViewClient";

/** On-chain game states — matches the contract's GameState enum. */
export type OnChainGameState = "Open" | "InProgress" | "Finished" | "Cancelled";

export interface OnChainRoundResult {
  eliminated: bigint;
  survivors: bigint;
  yieldSnapshot: bigint;
}

/**
 * The arena's full on-chain pool configuration, as returned by the arena
 * contract's `get_pool_config` view (#1572). Field names mirror the factory's
 * `PoolConfig` (`contract/factory/src/types.rs`).
 *
 * `roundDuration`/`startDeadline` are `0` until the first round starts —
 * the duration is recorded at `start_round`, not `initialize`.
 */
export interface OnChainArenaPoolConfig {
  stakeToken: string;
  yieldVault: string;
  entryFee: bigint;
  oracleContract: string;
  minPlayers: number;
  maxPlayers: number;
  roundDuration: number;
  startDeadline: number;
  /** Factory contract that deployed the arena. */
  factory: string;
  /** Factory pool id the arena was created under. */
  poolId: number;
}

/** Combined result of a single successful live-on-chain read (#1408). */
export interface OnChainArenaSnapshot {
  playerCount: number;
  gameState: OnChainGameState;
  yieldAccrued: number;
  optionCount: number;
}

export interface BatchedOnChainArenaSnapshot extends OnChainArenaSnapshot { arenaId: string }

/** One page of raw contract events as returned by Soroban RPC `getEvents`. */
export interface ArenaEventPage {
  events: ArenaProjectionEvent[];
  /** RPC's own view of the chain tip at the time of this call. */
  latestLedger: number;
  /**
   * Opaque pagination token for the next page, or null if this page reached
   * `latestLedger` (i.e. there is nothing further to fetch right now).
   */
  cursor: string | null;
}

/** Default page size for a single `getEvents` RPC call (#1382). */
export const DEFAULT_ARENA_EVENT_PAGE_SIZE = 1000;

/**
 * Map an on-chain GameState to the backend status string.
 *
 * The backend ArenaStats status field uses lowercase strings:
 * - "open"     → game is accepting players
 * - "active"   → game in progress (rounds running)
 * - "finished" → game over, winner determined, awaiting claim
 * - "settled"  → prize claimed, game fully resolved
 * - "cancelled" → game was cancelled
 *
 * The on-chain contract does not have a "Settled" state — once a game
 * is "Finished", the prize claim is tracked via the `is_prize_claimed`
 * storage flag. We map that to "settled" so the backend/frontend can
 * distinguish "finished but unclaimed" from "fully settled".
 */
export function mapGameStateToStatus(
  gameState: OnChainGameState,
  prizeClaimed: boolean,
): string {
  switch (gameState) {
    case "Open":
      return "open";
    case "InProgress":
      return "active";
    case "Finished":
      return prizeClaimed ? "settled" : "finished";
    case "Cancelled":
      return "cancelled";
    default:
      return "active";
  }
}

/** Contract integers decode to `number` or `bigint` depending on their width. */
function toBigInt(value: unknown): bigint {
  return BigInt(value as string | number | bigint);
}

function decodePoolConfig(raw: unknown): OnChainArenaPoolConfig {
  if (!raw || typeof raw !== "object") throw new Error("malformed PoolConfigView");
  const cfg = raw as Record<string, unknown>;
  return {
    stakeToken: String(cfg.stake_token),
    yieldVault: String(cfg.yield_vault),
    entryFee: toBigInt(cfg.entry_fee),
    oracleContract: String(cfg.oracle_contract),
    minPlayers: Number(cfg.min_players),
    maxPlayers: Number(cfg.max_players),
    roundDuration: Number(cfg.round_duration),
    startDeadline: Number(cfg.start_deadline),
    factory: String(cfg.factory),
    poolId: Number(cfg.pool_id),
  };
}

/** An unset winner decodes to null/undefined (or "" in a raw ledger entry). */
function decodeWinner(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

export class ArenaReader {
  constructor(private readonly client: ContractViewClient) {}

  /**
   * Read a resolved round and its yield snapshot. A missing result is a normal
   * unresolved-round response; transport and decoding failures are surfaced.
   */
  async getRoundResult(contractId: string, round: number): Promise<OnChainRoundResult | null> {
    const args = [nativeToScVal(round, { type: "u32" })];
    const readRecord = (fn: string) =>
      this.client.call(
        contractId,
        fn,
        args,
        (value) => value as Record<string, unknown> | null | undefined,
      );
    try {
      const result = await readRecord("get_round_result");
      if (result === null || result === undefined) return null;
      const snapshot = await readRecord("get_yield_snapshot");
      if (!("eliminated" in result) || !("survivors" in result)) {
        throw new Error("malformed RoundResult ScVal");
      }
      return {
        eliminated: toBigInt(result.eliminated),
        survivors: toBigInt(result.survivors),
        yieldSnapshot: toBigInt(snapshot?.accrued ?? result.yield_snapshot ?? 0),
      };
    } catch (error) {
      throw new OnChainReadError("get_round_result", contractId, readFailureCause(error));
    }
  }

  /**
   * Read the arena's game state (#1519).
   *
   * The contract always returns a state, so `absent` is never a valid outcome:
   * a failed read is `unavailable`, not a silent `"Open"`.
   */
  readGameState(contractId: string): Promise<OnChainReadResult<OnChainGameState>> {
    return this.client.read(
      contractId,
      "game_state",
      [],
      (value) => String(value) as OnChainGameState,
    );
  }

  /**
   * Read the player count (#1519). `0` is a legitimate `verified` value
   * (nobody has joined yet); a failed read is `unavailable`, never `0`.
   */
  readPlayerCount(contractId: string): Promise<OnChainReadResult<number>> {
    return this.client.read(contractId, "get_player_count", [], Number);
  }

  /**
   * Read the player list (#1519). A genuinely empty list is `verified` with
   * value `[]`; callers must not treat `unavailable` as an empty roster.
   */
  readPlayers(contractId: string): Promise<OnChainReadResult<string[]>> {
    return this.client.read(contractId, "get_players", [], (value) => value as string[]);
  }

  /**
   * Read the active player IDs from on-chain after a round has been resolved.
   *
   * The arena contract's `get_players` function returns
   * `Vec<(Address, PlayerState)>` where `PlayerState.active` is the
   * authoritative alive/eliminated flag set by `resolve_round`. Reading
   * this list replaces the TypeScript minority-wins re-implementation in
   * `computeEliminations` (issue #1098).
   *
   * @param contractId  Stellar contract ID of the arena (C…)
   * @param page        Pagination page index passed to `get_players` (0-based)
   * @returns           Array of on-chain wallet addresses that are still active
   */
  getActivePlayerIds(contractId: string, page = 0): Promise<string[]> {
    return this.client.call(
      contractId,
      "get_players",
      () => [nativeToScVal(page, { type: "u32" })],
      // Vec<(Address, PlayerState)> decodes to [address, { active, ... }] tuples.
      (value) =>
        (value as Array<[string, { active: boolean }]>)
          .filter(([, state]) => state.active)
          .map(([address]) => address),
    );
  }

  /**
   * Read the single winner address of a finished game, or null if not yet set.
   *
   * The arena contract stores exactly one winner via `set_winner` inside
   * `resolve_round` when `survivors <= 1`. This is the authoritative recipient
   * for the full prize pool (#1099).
   *
   * A failed read throws. Returning null would let the round commit as
   * RESOLVED with zero payouts, and resolveRound's state guard then rejects
   * every retry — stranding the winner's prize permanently.
   */
  async getWinner(contractId: string): Promise<string | null> {
    const ledgerEntries = this.client.ledgerEntrySource();
    if (ledgerEntries) {
      try {
        const winner = await readArenaHotStateOrSimulate(
          ledgerEntries,
          contractId,
          async () => undefined,
          (values) => {
            if (!("winner" in values)) return undefined;
            return values.winner === "" ? null : decodeWinner(values.winner);
          },
        );
        if (winner !== undefined) return winner;
      } catch {
        // Decode, layout, or RPC trouble falls through to simulation (#1768).
      }
    }
    return this.client.call(contractId, "get_winner", [], decodeWinner);
  }

  /**
   * Read which oracle contract the arena queries for its yield rate (#1512).
   * Throws on failure: an unreadable or uninitialized arena is a real error
   * here, not a legitimate "no value yet".
   */
  getOracleContract(contractId: string): Promise<string> {
    return this.client.call(contractId, "get_oracle_contract", [], String);
  }

  /**
   * Read the arena's canonical pool configuration from its own contract
   * (#1572). Throws on failure: a silently defaulted config would create a
   * rematch pool with the wrong terms.
   */
  getPoolConfig(contractId: string): Promise<OnChainArenaPoolConfig> {
    return this.client.call(contractId, "get_pool_config", [], decodePoolConfig);
  }

  /**
   * Read a player's complete per-arena status in one simulation (#1582). The
   * source of truth for backend eligibility checks. A non-player is a
   * `verified` status with `joined: false`; a failed read is `unavailable`.
   */
  readPlayerStatus(
    contractId: string,
    player: string,
  ): Promise<OnChainReadResult<OnChainPlayerStatus>> {
    return this.client.read(
      contractId,
      "get_player_status",
      () => [new Address(player).toScVal()],
      decodePlayerStatus,
    );
  }

  /**
   * Read the total yield accrued in the rwa-adapter vault (#1519). `0` is a
   * legitimate `verified` value; a failed read is `unavailable`, never `0` — a
   * silently zeroed yield would understate payouts.
   */
  readTotalYield(vaultContractId: string): Promise<OnChainReadResult<number>> {
    return this.client.read(vaultContractId, "get_total_yield", [], Number);
  }

  /**
   * Read player count, game state, and total yield in one all-or-nothing
   * attempt (#1408).
   *
   * Throws on ANY failure instead of defaulting a single field:
   * arenaStatsService needs to know whether "this batch of on-chain fields is
   * genuinely live" as one fact, so it can serve a flagged last-verified
   * snapshot instead of silently mixing live and stale data. Only the option
   * count falls back, because older arenas have no `get_option_count`.
   */
  async getSnapshotOrThrow(
    contractId: string,
    vaultContractId: string,
  ): Promise<OnChainArenaSnapshot> {
    try {
      const [playerCount, gameState, yieldAccrued, optionCount] = await Promise.all([
        this.client.call(contractId, "get_player_count", [], Number),
        this.client.call(contractId, "game_state", [], String),
        this.client.call(vaultContractId, "get_total_yield", [], Number),
        this.client.call(contractId, "get_option_count", [], Number).catch(() => 2),
      ]);
      return {
        playerCount,
        gameState: gameState as OnChainGameState,
        yieldAccrued,
        optionCount: optionCount === 3 ? 3 : 2,
      };
    } catch (error) {
      throw readFailureCause(error);
    }
  }

  /** Reads all arenas against one ledger snapshot, preventing mixed-ledger hydration. */
  async getSnapshots(
    contractIds: readonly string[],
    vaultContractId: string,
  ): Promise<{ ledgerSequence: number; snapshots: BatchedOnChainArenaSnapshot[] }> {
    if (contractIds.length === 0) return { ledgerSequence: 0, snapshots: [] };
    const ledgerSequence = await this.client.getLatestLedger();
    const snapshots = await Promise.all(
      contractIds.map(async (arenaId) => ({
        arenaId,
        ...(await this.getSnapshotOrThrow(arenaId, vaultContractId)),
      })),
    );
    return { ledgerSequence, snapshots };
  }

  /**
   * Fetch a single page of on-chain events for an arena contract, starting
   * either at `startLedger` (genesis/first page) or continuing from a prior
   * page's `cursor`, mirroring the underlying RPC contract.
   *
   * Performs exactly one RPC call — looping across pages and retry policy
   * belong to the replay engine (`services/projection/arenaProjectionReplay.ts`).
   *
   * @throws OnChainReadError on any RPC failure — callers must not treat a
   *   failed fetch as "no events" (that would silently truncate replay).
   */
  async getEvents(
    contractId: string,
    page: { startLedger: number } | { cursor: string },
    limit: number = DEFAULT_ARENA_EVENT_PAGE_SIZE,
  ): Promise<ArenaEventPage> {
    const response = await this.client.getEvents(contractId, page, limit);
    return {
      events: response.events.map(toArenaProjectionEvent),
      latestLedger: response.latestLedger,
      // A short page reached the chain tip, so there is nothing further to fetch.
      cursor: response.events.length >= limit ? response.cursor : null,
    };
  }
}

/** Reads of the staking contract (#1510, #1930). */

import { Address } from "@stellar/stellar-sdk";
import type { OnChainReadResult } from "../../types/onChainRead";
import type { ContractViewClient } from "./contractViewClient";

/** On-chain staking position for a single staker (#1510). */
export interface OnChainStakePosition {
  /** Principal-equivalent tracked by the contract, in token minor units. */
  amount: bigint;
  /** Pool shares owned by the staker. */
  shares: bigint;
}

/** Global staking pool totals (#1510). */
export interface OnChainStakingTotals {
  /** Total tokens staked across all stakers, in minor units. */
  totalStaked: bigint;
  /** Total shares outstanding across all stakers. */
  totalShares: bigint;
}

function toBigInt(value: unknown): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "number") return BigInt(Math.trunc(value));
  if (typeof value === "string") return BigInt(value);
  throw new Error(`Expected an integer amount, received ${typeof value}`);
}

/** A critical global storage key and whether it currently exists (#1516). */
export interface OnChainStorageKeyInfo {
  key: string;
  present: boolean;
}

export class StakingReader {
  constructor(private readonly client: ContractViewClient) {}

  /**
   * Read a staker's position.
   *
   * The contract returns a zeroed `StakePosition` for an unknown staker, which
   * is a legitimate `verified` zero (the staker has no position) — distinct
   * from `unavailable`, which carries no value at all.
   */
  readPosition(
    contractId: string,
    staker: string,
  ): Promise<OnChainReadResult<OnChainStakePosition>> {
    return this.client.read(
      contractId,
      "get_position",
      () => [new Address(staker).toScVal()],
      (value) => {
        const position = value as { amount?: unknown; shares?: unknown };
        return { amount: toBigInt(position.amount ?? 0), shares: toBigInt(position.shares ?? 0) };
      },
    );
  }

  /**
   * Read the staking pool's global totals. Two contract calls read against the
   * same ledger window; a failure of either makes the whole read `unavailable`
   * rather than reporting a half-updated pool.
   */
  readTotals(contractId: string): Promise<OnChainReadResult<OnChainStakingTotals>> {
    return this.client.readAs("staking_totals", contractId, async () => {
      const [staked, shares] = await Promise.all([
        this.client.simulate(contractId, "total_staked"),
        this.client.simulate(contractId, "total_shares"),
      ]);
      return {
        value: { totalStaked: toBigInt(staked.value), totalShares: toBigInt(shares.value) },
        ledgerSequence: staked.ledgerSequence ?? shares.ledgerSequence,
      };
    });
  }

  /** Minimum initial stake enforced by the contract, in token minor units. */
  readMinInitialStake(contractId: string): Promise<OnChainReadResult<bigint>> {
    return this.client.read(contractId, "min_initial_stake", [], toBigInt);
  }

  /**
   * Read a contract's critical-key storage inventory (#1516).
   *
   * The contract publishes its bounded set of critical *global* keys (never
   * per-staker keys) so the keeper knows which entries to request TTLs for. The
   * contract cannot report remaining TTL (the SDK exposes TTL only to the test
   * host), so this returns identity + presence only; headroom comes from RPC.
   */
  readStorageInventory(contractId: string): Promise<OnChainReadResult<OnChainStorageKeyInfo[]>> {
    return this.client.read(contractId, "storage_inventory", [], (value) =>
      (Array.isArray(value) ? value : []).map((row) => {
        const record = row as { key?: unknown; present?: unknown };
        return { key: String(record.key ?? ""), present: Boolean(record.present) };
      }),
    );
  }
}

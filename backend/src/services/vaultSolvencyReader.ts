/**
 * Vault solvency snapshot provider and reserve-state reader (#1901).
 *
 * `VaultShortfallWorker` was previously constructed with an injected snapshot
 * provider that production never wired, so its cover-proposal path (#1901) had
 * no data source. This module is that provider:
 *
 *   - Snapshots are derived from payout obligations the backend itself
 *     recorded: every arena with unresolved payout transactions is a liability,
 *     valued by that arena's outstanding transaction amounts.
 *   - The arena-side balance is the yield vault's on-chain `balance_of(arena)`
 *     for the configured vault contract, read through the shared view-call
 *     helper — never an estimated figure.
 *   - The reserve-state reader exposes the shortfall reserve contract's funded
 *     balance and today's cumulative cover, which the worker uses to clamp
 *     proposals to what the reserve can actually pay.
 */

import type { TransactionRecord } from "../types/payment";
import { Address } from "@stellar/stellar-sdk";
import { env } from "../config/env";
import { logger } from "../utils/logger";
import type { VaultSolvencySnapshot } from "../workers/vaultShortfallWorker";
import {
  callContractView,
  sorobanViewConfigFromEnv,
  viewResultToBigInt,
} from "./sorobanViewReader";

/** Payout statuses that still represent an unsettled obligation. */
const OPEN_PAYOUT_STATUSES = [
  "built",
  "queued",
  "awaiting_signature",
  "submitted",
] as const;

/** The slice of the payout repository the reader needs. */
export interface PayoutObligationSource {
  listByStatus(
    statuses: readonly string[],
    limit: number,
  ): Promise<TransactionRecord[]>;
}

/** One arena's outstanding payout obligations, in atomic stake units. */
interface ArenaObligations {
  arenaId: string;
  liabilitiesAtomic: bigint;
}

/** Aggregate open payout transactions into per-arena liabilities. */
export async function loadArenaObligations(
  source: PayoutObligationSource,
  limit = 500,
): Promise<ArenaObligations[]> {
  const records = await source.listByStatus([...OPEN_PAYOUT_STATUSES], limit);
  const byArena = new Map<string, bigint>();
  for (const record of records) {
    if (!record.arenaId) continue;
    const atomic = BigInt(record.amountStroops);
    byArena.set(record.arenaId, (byArena.get(record.arenaId) ?? 0n) + atomic);
  }
  return [...byArena.entries()]
    .filter(([, amount]) => amount > 0n)
    .map(([arenaId, liabilitiesAtomic]) => ({ arenaId, liabilitiesAtomic }));
}

/**
 * Build the production snapshot provider. Returns `null` when the vault
 * contract is unconfigured: without an on-chain balance source a snapshot
 * would assert solvency it cannot verify, so the worker stays unwired rather
 * than reporting fabricated coverage ratios.
 */
export async function createVaultSolvencySnapshotProviderFromEnv(
  source: PayoutObligationSource,
): (() => Promise<VaultSolvencySnapshot[]>) | null {
  const vaultContractId = env.RWA_VAULT_CONTRACT_ID;
  if (!vaultContractId) {
    logger.info(
      "VaultSolvencyReader: RWA_VAULT_CONTRACT_ID unset — shortfall cover proposals stay unwired",
    );
    return null;
  }
  const config = sorobanViewConfigFromEnv();

  return async () => {
    const obligations = await loadArenaObligations(source);
    const snapshots: VaultSolvencySnapshot[] = [];
    for (const obligation of obligations) {
      let balanceAtomic: bigint | null = null;
      let status: "solvent" | "insolvent" | "unknown" = "solvent";
      let coverageRatio: number | null = null;

      try {
        const read = await callContractView(
          config,
          vaultContractId,
          "balance_of",
          [new Address(obligation.arenaId)],
        );
        balanceAtomic = viewResultToBigInt(read);

        // Calculate coverage ratio and solvency status
        coverageRatio =
          obligation.liabilitiesAtomic === 0n
            ? Infinity
            : Number(balanceAtomic) / Number(obligation.liabilitiesAtomic);

        status = coverageRatio < 1.0 ? "insolvent" : "solvent";
      } catch (error) {
        // An unreadable balance is marked as unknown: do not propose covers
        // until the balance is readable. Raise an alert for operator review.
        logger.error(
          { arenaId: obligation.arenaId, error },
          "VaultSolvencyReader: vault balance read failed — marking snapshot as unknown",
        );
        status = "unknown";
        coverageRatio = null;
      }

      snapshots.push({
        arenaId: obligation.arenaId,
        balance: balanceAtomic,
        liabilities: obligation.liabilitiesAtomic,
        coverageRatio,
        status,
        checkedAt: new Date(),
      });
    }
    return snapshots;
  };
}

/**
 * Reserve funded balance plus today's cumulative cover, for proposal clamping.
 * `null` when the reserve contract is unconfigured.
 */
export function createReserveStateReaderFromEnv():
  | (() => Promise<{ balanceAtomic: bigint; coveredTodayAtomic: bigint }>)
  | null {
  const reserveContractId = env.RESERVE_CONTRACT_ID;
  if (!reserveContractId) return null;
  const config = sorobanViewConfigFromEnv();

  return async () => {
    const [balance, coveredToday] = await Promise.all([
      callContractView(config, reserveContractId, "balance"),
      callContractView(config, reserveContractId, "covered_today"),
    ]);
    return {
      balanceAtomic: viewResultToBigInt(balance),
      coveredTodayAtomic: viewResultToBigInt(coveredToday),
    };
  };
}

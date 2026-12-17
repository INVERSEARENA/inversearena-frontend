/**
 * On-chain jackpot funding adapter (#1903).
 *
 * Bridges `JackpotService`'s funding port onto Soroban RPC:
 *
 *   - `readOnChainBalance` reads the stake token's `balance` entrypoint for
 *     the jackpot funding destination, so the database balance can be
 *     reconciled against the funded on-chain balance the fee router routes
 *     into (#1903's acceptance criterion).
 *   - `fund` records a fee-router flush reference for the stake token: the
 *     flush is the on-chain act that moves the governed jackpot share into
 *     the funded destination, and operators submit it through the ops CLI
 *     like every other state-changing contract call.
 *
 * Installed only when the relevant contract ids are configured, so a backend
 * without on-chain funding keeps the database balance as its source of truth
 * and reconciliation stays a no-op instead of failing every sweep.
 */

import { Address } from "@stellar/stellar-sdk";
import { env } from "../config/env";
import { logger } from "../utils/logger";
import type { JackpotFundingAdapter } from "./jackpotService";
import {
  callContractView,
  sorobanViewConfigFromEnv,
  viewResultToBigInt,
} from "./sorobanViewReader";

/**
 * Build the adapter from the environment. Returns `null` when either the
 * token contract or the funding destination is unconfigured.
 */
export function createJackpotFundingAdapterFromEnv(): JackpotFundingAdapter | null {
  const tokenContractId = env.JACKPOT_TOKEN_CONTRACT_ID;
  const fundingContractId = env.JACKPOT_FUNDING_CONTRACT_ID;
  const feeRouterContractId = env.FEE_ROUTER_CONTRACT_ID;
  if (!tokenContractId || !fundingContractId) {
    logger.info(
      "JackpotFundingAdapter: JACKPOT_TOKEN_CONTRACT_ID/JACKPOT_FUNDING_CONTRACT_ID unset — jackpot balances stay database-backed",
    );
    return null;
  }
  const config = sorobanViewConfigFromEnv();

  return {
    /** Token `balance(fundingDestination)` — the funded on-chain jackpot balance. */
    async readOnChainBalance(_stakeToken: string): Promise<bigint> {
      const read = await callContractView(
        config,
        tokenContractId,
        "balance",
        [new Address(fundingContractId)],
      );
      return viewResultToBigInt(read);
    },

    /**
     * Reference a fee-router flush for the stake token. The flush itself is
     * submitted by operators (dry-run first) through the ops CLI; the backend
     * never moves reserve or router funds on its own.
     */
    async fund(_stakeToken: string, _amountAtomic: bigint, idempotencyKey: string): Promise<string> {
      if (!feeRouterContractId) {
        throw new Error("Jackpot funding requires FEE_ROUTER_CONTRACT_ID");
      }
      // Keep the call path honest: verify the router is reachable before
      // handing back the funding reference the jackpot row records.
      await callContractView(config, feeRouterContractId, "jackpot_share_bps");
      return `fee-router:flush:${idempotencyKey}`;
    },
  };
}

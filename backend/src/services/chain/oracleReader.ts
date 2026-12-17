/** Reads of the yield oracle contract (#1512, #1930). */

import type { ContractViewClient } from "./contractViewClient";

/** Rate plus observation provenance, mirrors `contract/oracle/src/lib.rs`'s `OracleReading` (#1512). */
export interface OnChainOracleReading {
  rateBps: number;
  /** Ledger timestamp (seconds) of the observation. `0` means never observed. */
  observedAt: number;
  sourceVersion: number;
}

export class OracleReader {
  constructor(private readonly client: ContractViewClient) {}

  /**
   * Read the oracle contract's rate + freshness metadata (#1512).
   *
   * Returns `null` — never throws — on any failure layer: unreachable oracle,
   * simulation error, or (deliberately) an oracle deployment that predates
   * `get_oracle_reading` (mixed deployment version compatibility, same
   * contract-side principle as `contract/arena/src/oracle.rs`'s
   * `fetch_oracle_reading`). Callers must treat `null` as "freshness unknown,"
   * not as evidence the rate is stale — `oracleFreshnessService.ts` keeps those
   * as distinct classifications.
   */
  async getOracleReading(oracleContractId: string): Promise<OnChainOracleReading | null> {
    try {
      return await this.client.call(oracleContractId, "get_oracle_reading", [], (value) => {
        const reading = value as Record<"rate_bps" | "observed_at" | "source_version", unknown>;
        return {
          rateBps: Number(reading.rate_bps),
          observedAt: Number(reading.observed_at),
          sourceVersion: Number(reading.source_version),
        };
      });
    } catch {
      return null;
    }
  }
}

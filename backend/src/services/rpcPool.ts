import {
  SorobanRpcPool,
  type ProviderHealthStats,
} from "../../../frontend/src/shared/lib/stellar/sorobanRpcPool";
import { getStellarConfig } from "../config/stellarConfig";
import {
  sorobanRpcProviderHealthScore,
  sorobanRpcProviderLatencySeconds,
  sorobanRpcProviderLedgerLag,
  sorobanRpcProviderStatus,
  sorobanRpcFailoversTotal,
  sorobanRpcProviderErrorsTotal,
} from "../metrics/domains/soroban.metrics";

let backendRpcPool: SorobanRpcPool | null = null;

function publishPoolMetrics(stats: ProviderHealthStats[]): void {
  for (const s of stats) {
    sorobanRpcProviderHealthScore.set({ provider: s.url }, s.healthScore);
    sorobanRpcProviderLatencySeconds.set({ provider: s.url }, s.latencyMs / 1000);
    sorobanRpcProviderLedgerLag.set({ provider: s.url }, s.ledgerLag);
    sorobanRpcProviderStatus.set(
      {
        provider: s.url,
        status: s.isHealthy ? "healthy" : s.isLagging ? "lagging" : "down",
      },
      s.isHealthy ? 1 : 0,
    );
  }
}

export function getBackendRpcPool(): SorobanRpcPool {
  if (!backendRpcPool) {
    const cfg = getStellarConfig();
    backendRpcPool = new SorobanRpcPool({
      urls: cfg.sorobanRpcUrls,
      maxLedgerLag: cfg.sorobanMaxLedgerLag,
      onMetricsUpdate: publishPoolMetrics,
      onFailover: (fromUrl, toUrl, reason) => {
        sorobanRpcFailoversTotal.inc({ from_provider: fromUrl, to_provider: toUrl });
        const errorType = reason.includes("timed out") ? "timeout" : "rpc_error";
        sorobanRpcProviderErrorsTotal.inc({ provider: fromUrl, error_type: errorType });
      },
    });
  }
  return backendRpcPool;
}

export function resetBackendRpcPoolForTest(): void {
  backendRpcPool = null;
}

export interface HorizonTransactionLookupResult {
  status: "SUCCESS" | "FAILED" | "NOT_FOUND";
  ledger?: number;
  resultXdr?: string;
  resultMetaXdr?: string;
  errorMessage?: string;
}

export interface TransactionHistoryClient {
  getTransaction(hash: string): Promise<HorizonTransactionLookupResult>;
}

/**
 * Fallback lookup client backed by Horizon's `/transactions/:hash` endpoint
 * for cases where Soroban RPC's short retention window has already pruned
 * an older submitted transaction (#1968).
 */
export function createHorizonHistoryClient(
  horizonUrl: string,
  fetchImpl: typeof fetch = fetch,
): TransactionHistoryClient {
  const baseUrl = horizonUrl.trim().replace(/\/+$/, "");
  return {
    async getTransaction(hash: string): Promise<HorizonTransactionLookupResult> {
      const response = await fetchImpl(`${baseUrl}/transactions/${encodeURIComponent(hash)}`, {
        headers: { Accept: "application/json" },
      });
      if (response.status === 404) {
        return { status: "NOT_FOUND" };
      }
      if (!response.ok) {
        throw new Error(`Horizon transaction lookup failed with HTTP ${response.status}`);
      }
      const payload = (await response.json()) as {
        successful?: boolean;
        ledger?: number;
        result_xdr?: string;
        result_meta_xdr?: string;
      };
      return {
        status: payload.successful ? "SUCCESS" : "FAILED",
        ledger: typeof payload.ledger === "number" ? payload.ledger : undefined,
        resultXdr: payload.result_xdr,
        resultMetaXdr: payload.result_meta_xdr,
      };
    },
  };
}

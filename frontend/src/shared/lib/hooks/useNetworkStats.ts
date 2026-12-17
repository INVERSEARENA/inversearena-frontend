"use client";

/**
 * Live protocol-wide network statistics (#1904).
 *
 * Reads the verified `/api/stats/network` aggregate through the shared query
 * cache. Both the dashboard MetricsPanel and games GamesStats consume this
 * hook, so concurrent mounts share a single request.
 */
import { useQuery } from "@tanstack/react-query";
import { z } from "zod";
import { apiClient } from "@/shared/lib/api/client";
import { queryKeys } from "@/shared/lib/query/queryClient";

export const networkStatsSchema = z.object({
  tvlByAsset: z.array(
    z.object({
      asset: z.string(),
      amountAtomic: z.string(),
      fiatUsd: z.number().nullable(),
    }),
  ),
  liveArenas: z.number(),
  activePlayers24h: z.number(),
  settledVolumeAtomic: z.string(),
  asOfLedger: z.number().nullable(),
  generatedAt: z.string(),
  stale: z.boolean(),
  network: z.string(),
});

export type NetworkStats = z.infer<typeof networkStatsSchema>;

/** Format a 7-decimal atomic amount for display without floating-point drift. */
export function formatAtomicAmount(amountAtomic: string, decimals = 7): string {
  try {
    const value = BigInt(amountAtomic);
    const negative = value < 0n;
    const absolute = negative ? -value : value;
    const divisor = 10n ** BigInt(decimals);
    const whole = absolute / divisor;
    const fraction = (absolute % divisor).toString().padStart(decimals, "0").replace(/0+$/, "");
    return `${negative ? "-" : ""}${whole.toLocaleString()}${fraction ? `.${fraction}` : ""}`;
  } catch {
    return "0";
  }
}

export interface UseNetworkStatsResult {
  data: NetworkStats | null;
  /** "loading" | "success" | "error", matching the previous polling panels. */
  status: "loading" | "success" | "error";
  loading: boolean;
  error: string | null;
  /** True when asOfLedger lags beyond the backend freshness threshold. */
  stale: boolean;
  asOfLedger: number | null;
  refresh: () => void;
}

export function useNetworkStats(network?: string): UseNetworkStatsResult {
  const query = useQuery({
    queryKey: queryKeys.stats.network(network),
    queryFn: async ({ signal }) => {
      const payload = await apiClient.get<unknown>("/api/stats/network", {
        signal,
        params: network ? { network } : undefined,
      });
      return networkStatsSchema.parse(payload);
    },
    refetchInterval: 15_000,
  });

  return {
    data: query.data ?? null,
    status: query.isPending ? "loading" : query.isError ? "error" : "success",
    loading: query.isLoading,
    error: query.error instanceof Error ? query.error.message : null,
    stale: query.data?.stale ?? false,
    asOfLedger: query.data?.asOfLedger ?? null,
    refresh: () => void query.refetch(),
  };
}

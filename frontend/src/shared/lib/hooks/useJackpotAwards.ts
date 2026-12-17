"use client";

/**
 * The signed-in player's jackpot awards (#1903).
 *
 * Sourced from the verified backend (`/api/jackpots/me/awards`) — never from
 * fixtures — so the profile and claim inbox can show each award's payout
 * status, operator-visible failure reason and on-chain transaction link.
 */

import { useQuery } from "@tanstack/react-query";
import { z } from "zod";
import { apiClient } from "@/shared/lib/api/client";
import { queryKeys } from "@/shared/lib/query/queryClient";

export const jackpotAwardSchema = z.object({
  id: z.string(),
  jackpotId: z.string(),
  arenaId: z.string(),
  winnerId: z.string(),
  amountAtomic: z.string(),
  awardReason: z.string(),
  status: z.enum(["pending", "processing", "paid", "failed"]).or(z.string()),
  failureReason: z.string().nullable(),
  txHash: z.string().nullable(),
  paidAt: z.string().nullable(),
  createdAt: z.string(),
});

export type JackpotAwardView = z.infer<typeof jackpotAwardSchema>;

export interface UseJackpotAwardsResult {
  awards: JackpotAwardView[];
  loading: boolean;
  error: string | null;
  refresh: () => void;
}

export function useJackpotAwards(limit = 50): UseJackpotAwardsResult {
  const query = useQuery({
    queryKey: queryKeys.profile.jackpotAwards(),
    queryFn: async ({ signal }) => {
      const payload = await apiClient.get<unknown>("/api/jackpots/me/awards", {
        signal,
        params: { limit },
      });
      const parsed = z.object({ awards: z.array(jackpotAwardSchema) }).parse(payload);
      return parsed.awards;
    },
  });

  return {
    awards: query.data ?? [],
    loading: query.isPending,
    error: query.error instanceof Error ? query.error.message : null,
    refresh: () => void query.refetch(),
  };
}

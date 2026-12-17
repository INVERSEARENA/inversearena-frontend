"use client";

/** Responsible-play limits (#1902) shared between profile settings and join UI. */
import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import { z } from "zod";
import { apiClient } from "@/shared/lib/api/client";
import { queryKeys } from "@/shared/lib/query/queryClient";

const atomicMapSchema = z.record(z.string(), z.string());

const pendingIncreaseSchema = z.object({
  window: z.enum(["daily", "weekly", "monthly"]),
  asset: z.string(),
  amountAtomic: z.string(),
  executeAfter: z.string(),
});

export const playerLimitsSchema = z.object({
  userId: z.string(),
  dailyLimitAtomic: atomicMapSchema,
  weeklyLimitAtomic: atomicMapSchema,
  monthlyLimitAtomic: atomicMapSchema,
  maxConcurrentArenas: z.number().nullable(),
  selfExclusionUntil: z.string().nullable(),
  excluded: z.boolean(),
  sessionReminderMinutes: z.number().nullable(),
  pendingIncreases: z.array(pendingIncreaseSchema),
  budgets: z.record(
    z.string(),
    z.object({
      daily: z.string().nullable(),
      weekly: z.string().nullable(),
      monthly: z.string().nullable(),
    }),
  ).optional(),
});

export type PlayerLimits = z.infer<typeof playerLimitsSchema>;

export function usePlayerLimits(): UseQueryResult<PlayerLimits> {
  return useQuery({
    queryKey: queryKeys.profile.limits(),
    queryFn: async ({ signal }) => {
      const payload = await apiClient.get<unknown>("/api/users/me/limits", { signal });
      return playerLimitsSchema.parse(payload);
    },
  });
}

/** Smallest remaining budget across configured windows for an asset. */
export function tightestRemainingBudget(
  limits: PlayerLimits | undefined,
  asset: string,
): string | null {
  const budget = limits?.budgets?.[asset];
  if (!budget) return null;
  const values = [budget.daily, budget.weekly, budget.monthly]
    .filter((value): value is string => value !== null)
    .map((value) => {
      try { return BigInt(value); } catch { return null; }
    })
    .filter((value): value is bigint => value !== null)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return values[0]?.toString() ?? null;
}

"use client";

/**
 * Responsible-play limit settings (#1902).
 *
 * Renders the player's configured limits and remaining budgets from the
 * verified `/api/users/me/limits` endpoint, and submits changes through
 * `PUT /api/users/me/limits`. Decreases apply immediately; increases are
 * staged behind the backend's cooling-off delay and shown as pending, so the
 * UI never claims an increase is live before the server agrees.
 */

import { useState } from "react";
import { usePlayerLimits, type PlayerLimits } from "@/shared/lib/hooks/usePlayerLimits";
import { apiClient } from "@/shared/lib/api/client";
import { formatAtomicAmount } from "@/shared/lib/hooks/useNetworkStats";

interface BudgetRow {
  daily: string | null;
  weekly: string | null;
  monthly: string | null;
}

const WINDOWS = ["daily", "weekly", "monthly"] as const;
type Window = (typeof WINDOWS)[number];

/** Pick the configured limit map for one window without dynamic key access. */
function limitMapForWindow(
  limits: PlayerLimits | undefined,
  window: Window,
): Record<string, string> {
  if (!limits) return {};
  if (window === "daily") return limits.dailyLimitAtomic;
  if (window === "weekly") return limits.weeklyLimitAtomic;
  return limits.monthlyLimitAtomic;
}

function atomicFieldToNumber(value: string): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/** Atomic units are strings end to end; only the edit box rounds for display. */
function budgetRemaining(row: BudgetRow | undefined): string | null {
  if (!row) return null;
  const values = WINDOWS.map((window) => row[window]).filter(
    (value): value is string => value !== null,
  );
  if (values.length === 0) return null;
  return values.reduce((min, value) => (BigInt(value) < BigInt(min) ? value : min), values[0]);
}

export function PlayerLimitsSettings() {
  const { data, status, error, refetch } = usePlayerLimits();
  const [maxConcurrent, setMaxConcurrent] = useState("");
  const [selfExcludeDays, setSelfExcludeDays] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function submitUpdate(body: Record<string, unknown>) {
    setSubmitting(true);
    setSubmitError(null);
    setNotice(null);
    try {
      await apiClient.put("/api/users/me/limits", body);
      setNotice("Saved. Decreases apply immediately; increases take effect after the cooling-off period.");
      await refetch();
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : "Failed to update limits");
    } finally {
      setSubmitting(false);
    }
  }

  const assets = new Set([
    ...Object.keys(data?.dailyLimitAtomic ?? {}),
    ...Object.keys(data?.weeklyLimitAtomic ?? {}),
    ...Object.keys(data?.monthlyLimitAtomic ?? {}),
  ]);

  return (
    <div className="border border-white/5 bg-black/20 p-6 space-y-6">
      {status === "loading" ? (
        <p className="text-xs text-zinc-500 font-mono uppercase tracking-widest">
          LOADING_LIMITS…
        </p>
      ) : status === "error" ? (
        <div className="text-xs text-neon-pink font-mono uppercase flex items-center justify-between">
          <span>{error ?? "LIMITS UNAVAILABLE"}</span>
          <button type="button" onClick={() => void refetch()} className="underline text-zinc-400">
            RETRY
          </button>
        </div>
      ) : (
        <>
          {data?.excluded ? (
            <p className="border border-neon-pink/40 bg-neon-pink/5 p-3 text-[10px] font-mono uppercase tracking-widest text-neon-pink">
              Self-excluded until {data.selfExclusionUntil}
            </p>
          ) : null}

          {notice ? (
            <p className="border border-neon-green/40 bg-neon-green/5 p-3 text-[10px] font-mono uppercase tracking-widest text-neon-green">
              {notice}
            </p>
          ) : null}
          {submitError ? (
            <p className="border border-neon-pink/40 bg-neon-pink/5 p-3 text-[10px] font-mono uppercase tracking-widest text-neon-pink">
              {submitError}
            </p>
          ) : null}

          <div className="space-y-2">
            <h4 className="text-[10px] font-bold tracking-[0.2em] text-zinc-500 uppercase">
              REMAINING_BUDGET
            </h4>
            {assets.size === 0 ? (
              <p className="text-xs text-zinc-500">
                No spend limits configured. Set one below to cap your daily, weekly
                or monthly entry spend.
              </p>
            ) : (
              [...assets].map((asset) => {
                const budget = budgetRemaining(data?.budgets?.[asset]);
                return (
                  <p key={asset} className="text-xs font-mono text-zinc-300">
                    {asset}:{" "}
                    <span className="text-neon-green">
                      {budget ? formatAtomicAmount(budget) : "—"}
                    </span>{" "}
                    remaining
                  </p>
                );
              })
            )}
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            {(
              [
                ["daily", limitMapForWindow(data, "daily")],
                ["weekly", limitMapForWindow(data, "weekly")],
                ["monthly", limitMapForWindow(data, "monthly")],
              ] as const
            ).map(([window, limits]) => {
              const entries = Object.entries(limits);
              return (
                <div key={window} className="space-y-1">
                  <h5 className="text-[10px] font-bold tracking-[0.2em] text-zinc-500 uppercase">
                    {window.toUpperCase()}_LIMIT
                  </h5>
                  {entries.length === 0 ? (
                    <p className="text-xs text-zinc-600">none</p>
                  ) : (
                    entries.map(([asset, amount]) => (
                      <p key={`${window}:${asset}`} className="text-xs font-mono text-zinc-300">
                        {asset}: {formatAtomicAmount(amount)}
                      </p>
                    ))
                  )}
                </div>
              );
            })}
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="space-y-2">
              <h5 className="text-[10px] font-bold tracking-[0.2em] text-zinc-500 uppercase">
                MAX_CONCURRENT_ARENAS:{" "}
                <span className="text-zinc-300">{data?.maxConcurrentArenas ?? "—"}</span>
              </h5>
              <input
                aria-label="New maximum concurrent arenas"
                value={maxConcurrent}
                onChange={(event) => setMaxConcurrent(event.target.value)}
                placeholder="e.g. 3"
                className="w-full rounded-lg border border-white/20 bg-[#08101b] px-3 py-2 text-sm text-white"
              />
              <button
                type="button"
                disabled={submitting || maxConcurrent.trim() === ""}
                onClick={() =>
                  void submitUpdate({
                    maxConcurrentArenas: atomicFieldToNumber(maxConcurrent),
                  })
                }
                className="text-[10px] uppercase tracking-widest border border-white/20 px-3 py-2 text-zinc-300 hover:text-white disabled:opacity-40"
              >
                Update concurrent-arena limit
              </button>
            </div>

            <div className="space-y-2">
              <h5 className="text-[10px] font-bold tracking-[0.2em] text-zinc-500 uppercase">
                SELF_EXCLUSION
              </h5>
              <input
                aria-label="Self-exclusion period in days"
                value={selfExcludeDays}
                onChange={(event) => setSelfExcludeDays(event.target.value)}
                placeholder="days (e.g. 30)"
                inputMode="numeric"
                className="w-full rounded-lg border border-white/20 bg-[#08101b] px-3 py-2 text-sm text-white"
              />
              <button
                type="button"
                disabled={submitting || selfExcludeDays.trim() === ""}
                onClick={() =>
                  void submitUpdate({
                    selfExclusionUntil: new Date(
                      Date.now() + atomicFieldToNumber(selfExcludeDays) * 86_400_000,
                    ).toISOString(),
                  })
                }
                className="text-[10px] uppercase tracking-widest border border-neon-pink/40 px-3 py-2 text-neon-pink hover:bg-neon-pink/10 disabled:opacity-40"
              >
                Start self-exclusion
              </button>
              <p className="text-[9px] text-zinc-600 uppercase tracking-widest">
                Self-exclusion can be extended but never shortened.
              </p>
            </div>
          </div>

          {data?.pendingIncreases?.length ? (
            <div className="space-y-1 border-t border-white/5 pt-3">
              <h5 className="text-[10px] font-bold tracking-[0.2em] text-zinc-500 uppercase">
                PENDING_INCREASES
              </h5>
              {data.pendingIncreases.map((item, index) => (
                <p key={index} className="text-[10px] font-mono text-zinc-400">
                  {item.asset === "maxConcurrentArenas"
                    ? `${item.amountAtomic} arenas`
                    : `${formatAtomicAmount(item.amountAtomic)} ${item.asset}`}{" "}
                  · {item.window} · effective after {item.executeAfter}
                </p>
              ))}
            </div>
          ) : null}

          <p className="text-[9px] text-zinc-600 font-mono uppercase tracking-widest">
            Direct contract calls bypass these limits; the join UI and sponsored
            entries enforce them (#1902).
          </p>
        </>
      )}
    </div>
  );
}

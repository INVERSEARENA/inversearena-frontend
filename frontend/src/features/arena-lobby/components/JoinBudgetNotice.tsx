"use client";

/**
 * Remaining responsible-play budget in the join flow (#1902).
 *
 * Rendered inside the join funding panel so a player sees their remaining
 * spend budget for every asset they have configured a limit on, before they
 * sign the join transaction. Backend enforcement is authoritative; this view
 * only discloses it.
 */

import {
  tightestRemainingBudget,
  usePlayerLimits,
} from "@/shared/lib/hooks/usePlayerLimits";
import { formatAtomicAmount } from "@/shared/lib/hooks/useNetworkStats";

export function JoinBudgetNotice() {
  const { data, status } = usePlayerLimits();

  if (status === "loading") {
    return (
      <p className="text-[10px] font-mono uppercase tracking-widest text-zinc-600">
        CHECKING_SPEND_LIMITS…
      </p>
    );
  }
  if (status === "error" || !data) return null;

  const assets = new Set([
    ...Object.keys(data.dailyLimitAtomic),
    ...Object.keys(data.weeklyLimitAtomic),
    ...Object.keys(data.monthlyLimitAtomic),
  ]);
  if (assets.size === 0) return null;

  return (
    <div className="mt-3 space-y-1 border-t border-white/10 pt-2">
      <span className="text-[10px] font-semibold uppercase tracking-[0.22em] text-white/40">
        Remaining spend budget
      </span>
      {[...assets].map((asset) => {
        const remaining = tightestRemainingBudget(data, asset);
        return (
          <p key={asset} className="text-xs font-mono text-zinc-300">
            {asset}:{" "}
            <span className={remaining === "0" ? "text-neon-pink" : "text-neon-green"}>
              {remaining === null ? "—" : formatAtomicAmount(remaining)}
            </span>
          </p>
        );
      })}
      {data.excluded ? (
        <p className="text-[10px] font-mono uppercase tracking-widest text-neon-pink">
          Self-excluded until {data.selfExclusionUntil}
        </p>
      ) : null}
    </div>
  );
}

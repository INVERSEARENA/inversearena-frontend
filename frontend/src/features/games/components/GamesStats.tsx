"use client";

import { formatAtomicAmount, useNetworkStats } from "@/shared/lib/hooks/useNetworkStats";

/**
 * Network-wide totals for the games page (#1904), backed by the verified
 * `/api/stats/network` aggregate instead of local fixtures.
 */
export const GamesStats = () => {
  const { data, status, stale, asOfLedger, refresh } = useNetworkStats();

  const totalAtomic = (data?.tvlByAsset ?? []).reduce(
    (sum, asset) => sum + BigInt(asset.amountAtomic),
    0n,
  );
  const liveSurvivors = data?.activePlayers24h ?? 0;
  const unavailable = status === "error" || !data;

  return (
    <div className="flex gap-12 bg-black/40 border border-white/5 p-6 backdrop-blur-sm self-start">
      <div className="flex flex-col">
        <span className="text-[9px] font-mono tracking-[0.2em] text-zinc-500 uppercase font-bold mb-2">
          GLOBAL_POOL_TOTAL
        </span>
        <span className="text-3xl font-extralight tracking-tighter text-neon-green family-mono">
          {status === "loading" && !data ? "..." : unavailable ? "—" : `$${formatAtomicAmount(totalAtomic.toString())}`}
        </span>
      </div>
      <div className="flex flex-col">
        <span className="text-[9px] font-mono tracking-[0.2em] text-zinc-500 uppercase font-bold mb-2">
          LIVE_SURVIVORS
        </span>
        <span className="text-3xl font-extralight tracking-tighter text-neon-pink family-mono">
          {status === "loading" && !data ? "..." : unavailable ? "—" : liveSurvivors.toLocaleString()}
        </span>
      </div>
      {(stale || status === "error") && (
        <div className="flex flex-col justify-center gap-1 text-[9px] font-mono tracking-[0.2em] uppercase">
          <span className={stale ? "text-yellow-400" : "text-neon-pink"}>
            {stale ? `STALE${asOfLedger !== null ? ` · LEDGER ${asOfLedger}` : ""}` : "DATA UNAVAILABLE"}
          </span>
          <button type="button" onClick={refresh} className="text-zinc-500 hover:text-zinc-200">
            Retry
          </button>
        </div>
      )}
    </div>
  );
};

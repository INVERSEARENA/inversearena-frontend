"use client";

import {
  useNetworkStats,
} from "@/shared/lib/hooks/useNetworkStats";

/**
 * Protocol-wide metrics (#1904). Values come from the verified
 * `/api/stats/network` endpoint via the shared query cache — no mock data.
 */
export function MetricsPanel() {
  const { data, status, stale, asOfLedger, refresh } = useNetworkStats();

  const unavailable = status === "error" || !data;
  const liveArenas = data?.liveArenas ?? 0;
  const activePlayers = data?.activePlayers24h ?? 0;

  return (
    <div className="border-3 border-[#1c2739] bg-black/40 p-5 font-mono">
      <div className="flex items-center justify-between text-xs">
        <span className="font-medium tracking-wider text-zinc-500">
          LIVE ARENAS
        </span>
        <span className="font-bold tracking-wider text-[#37FF1C]">
          {status === "loading" && !data ? "..." : unavailable ? "UNAVAILABLE" : liveArenas.toLocaleString()}
        </span>
      </div>

      <div className="my-4 h-px bg-white/5" />

      <div className="flex items-center justify-between text-xs">
        <span className="font-medium tracking-wider text-zinc-500">
          ACTIVE PLAYERS (24H)
        </span>
        <span className="font-mono text-zinc-300">
          {status === "loading" && !data ? "..." : unavailable ? "—" : activePlayers.toLocaleString()}
        </span>
      </div>

      {(stale || status === "error") && (
        <div className="mt-4 flex items-center justify-between border-t border-white/5 pt-3 text-[9px] tracking-wider">
          <span className={stale ? "text-yellow-400" : "text-[#FF0055]"}>
            {stale ? `STALE${asOfLedger !== null ? ` · LEDGER ${asOfLedger}` : ""}` : "DATA UNAVAILABLE"}
          </span>
          <button
            type="button"
            onClick={refresh}
            className="uppercase text-zinc-500 transition-colors hover:text-zinc-200"
          >
            Retry
          </button>
        </div>
      )}
    </div>
  );
}

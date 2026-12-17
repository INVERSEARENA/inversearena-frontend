"use client";

/**
 * Jackpot award list for the profile (#1903).
 *
 * Every row shows the award's amount, the payout status the backend worker
 * maintains (`pending` → `paid`/`failed`), the operator-visible failure
 * reason when one exists, and a link to the payout transaction once a hash is
 * recorded — so a promised award is never indistinguishable from a paid one.
 */

import { useJackpotAwards } from "@/shared/lib/hooks/useJackpotAwards";
import { formatAtomicAmount } from "@/shared/lib/hooks/useNetworkStats";

const STATUS_STYLES: Record<string, string> = {
  pending: "text-amber-400 bg-amber-400/10",
  processing: "text-amber-400 bg-amber-400/10",
  paid: "text-neon-green bg-neon-green/10",
  failed: "text-neon-pink bg-neon-pink/10",
};

function explorerUrl(txHash: string): string {
  return `https://stellar.expert/explorer/testnet/tx/${txHash}`;
}

export function JackpotAwardsPanel() {
  const { awards, loading, error, refresh } = useJackpotAwards();

  return (
    <div className="border border-white/5 bg-black/20 p-6 space-y-4">
      {loading ? (
        <p className="text-xs text-zinc-500 font-mono uppercase tracking-widest">
          LOADING_AWARDS…
        </p>
      ) : error ? (
        <div className="text-xs text-neon-pink font-mono uppercase flex items-center justify-between">
          <span>{error}</span>
          <button type="button" onClick={refresh} className="underline text-zinc-400">
            RETRY
          </button>
        </div>
      ) : awards.length === 0 ? (
        <p className="text-xs text-zinc-500">
          No jackpot awards yet. Awards appear here when you meet a jackpot rule,
          with their payout status.
        </p>
      ) : (
        <ul className="space-y-3">
          {awards.map((award) => (
            <li
              key={award.id}
              className="border-l-2 border-white/10 pl-3 py-2 space-y-1"
            >
              <div className="flex items-baseline justify-between gap-2">
                <span className="text-sm text-zinc-200 font-mono">
                  {formatAtomicAmount(award.amountAtomic)} · {award.awardReason}
                </span>
                <span
                  className={`shrink-0 px-2 py-0.5 text-[9px] font-bold uppercase tracking-widest ${
                    STATUS_STYLES[award.status] ?? "text-zinc-400 bg-white/5"
                  }`}
                >
                  {award.status}
                </span>
              </div>
              <p className="text-[10px] text-zinc-500 font-mono">
                arena {award.arenaId} · {award.createdAt.slice(0, 10)}
                {award.paidAt ? ` · paid ${award.paidAt.slice(0, 10)}` : ""}
              </p>
              {award.failureReason ? (
                <p className="text-[10px] text-amber-400 font-mono uppercase tracking-widest">
                  {award.failureReason}
                </p>
              ) : null}
              {award.txHash ? (
                <a
                  href={explorerUrl(award.txHash)}
                  target="_blank"
                  rel="noreferrer"
                  className="text-[10px] text-neon-green underline font-mono"
                >
                  tx {award.txHash.slice(0, 10)}…
                </a>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

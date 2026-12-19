"use client";

import { useDashboardBootstrap } from "../hooks/useDashboardBootstrap";
import type { BootstrapSections } from "../model/bootstrap";

function Stat<T>({
  label,
  section,
  format,
}: {
  label: string;
  section: { data: T | null; pending: boolean; state: string } | undefined;
  format: (data: T) => string;
}) {
  const value = section?.data
    ? format(section.data)
    : !section || section.pending
      ? "..."
      : "UNAVAILABLE";

  return (
    <div>
      <dt className="text-xs font-medium tracking-wider text-zinc-500">{label}</dt>
      <dd className="mt-1 text-sm text-zinc-300">
        {value}
        {section?.data && section.state === "stale" && (
          <span className="ml-2 text-[9px] tracking-wider text-yellow-400">STALE</span>
        )}
      </dd>
    </div>
  );
}

/** The signed-in wallet's dashboard sections; each renders as soon as it arrives. */
export function AccountOverview() {
  const { isAuthenticated, isError, sections } = useDashboardBootstrap();
  if (!isAuthenticated) return null;

  if (isError) {
    return (
      <div className="border-3 border-[#1c2739] bg-black/40 p-5 font-mono text-xs text-[#FF0055]">
        ACCOUNT DATA UNAVAILABLE
      </div>
    );
  }

  const stat = <Name extends keyof BootstrapSections>(name: Name) => sections?.[name];

  return (
    <dl className="grid grid-cols-2 gap-4 border-3 border-[#1c2739] bg-black/40 p-5 font-mono md:grid-cols-5">
      <Stat label="GAMES WON" section={stat("profile")} format={(p) => `${p.gamesWon} / ${p.gamesPlayed}`} />
      <Stat label="WATCHLIST" section={stat("watchlist")} format={(w) => String(w.watchedArenaIds.length)} />
      <Stat
        label="EXPOSURE"
        section={stat("portfolio")}
        format={(p) => `${p.totalExposure.toLocaleString()} (${p.totalPendingClaims.toLocaleString()} claimable)`}
      />
      <Stat label="IN-APP ALERTS" section={stat("notifications")} format={(n) => (n.inAppEnabled ? "ON" : "OFF")} />
      <Stat label="PLATFORM" section={stat("platform")} format={(p) => (p.active ? "MAINTENANCE" : "OPERATIONAL")} />
    </dl>
  );
}

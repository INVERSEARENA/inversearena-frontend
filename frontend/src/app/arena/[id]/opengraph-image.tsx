import { ImageResponse } from "next/og";
import { getLocale } from "next-intl/server";

export const runtime = "edge";
export const revalidate = 60;
export const alt = "Inverse Arena";
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";

interface ArenaShareStats {
  arenaName?: string;
  currentPot?: number;
  playerCount?: number;
  maxPlayers?: number;
  currentRound?: number;
  stakeToken?: string;
  status?: string;
}

interface PageProps {
  params: Promise<{ id: string }>;
}

function truncate(value: string, maxLength: number): string {
  const characters = Array.from(value);
  return characters.length > maxLength
    ? `${characters.slice(0, maxLength - 1).join("")}…`
    : value;
}

export default async function OpenGraphImage({ params }: PageProps) {
  const { id } = await params;
  const locale = await getLocale();
  const isSpanish = locale === "es";
  const api = process.env.NEXT_PUBLIC_API_BASE_URL ?? "http://localhost:4000";
  let stats: ArenaShareStats = {};

  try {
    const response = await fetch(
      api + "/api/arenas/" + encodeURIComponent(id) + "/stats",
      { next: { revalidate: 60 } },
    );
    if (response.ok) stats = (await response.json()) as ArenaShareStats;
  } catch {
    // The image still renders a safe fallback when the backend is unavailable.
  }

  const name = truncate(stats.arenaName?.trim() || `Arena ${id.slice(0, 12)}`, 32);
  const settled = stats.status?.toLowerCase() === "settled";
  const pool =
    typeof stats.currentPot === "number" && Number.isFinite(stats.currentPot)
      ? `${stats.currentPot} ${stats.stakeToken ?? "XLM"}`
      : null;
  const statusText = isSpanish
    ? settled
      ? `Finalizada · ${stats.currentRound ?? 0} rondas`
      : `${stats.playerCount ?? 0}${stats.maxPlayers ? `/${stats.maxPlayers}` : ""} jugadores`
    : settled
      ? `Settled · ${stats.currentRound ?? 0} rounds`
      : `${stats.playerCount ?? 0}${stats.maxPlayers ? `/${stats.maxPlayers}` : ""} players`;
  const poolLabel = isSpanish ? "Pozo" : "Pool";

  return new ImageResponse(
    (
      <div
        style={{
          background: "#071122",
          color: "white",
          display: "flex",
          flexDirection: "column",
          justifyContent: "space-between",
          padding: "64px",
          width: "100%",
          height: "100%",
          fontFamily: "sans-serif",
        }}
      >
        <div style={{ display: "flex", fontSize: 28, color: "#37ff1c" }}>
          INVERSE ARENA
        </div>
        <div style={{ display: "flex", flexDirection: "column", gap: 18 }}>
          <div style={{ display: "flex", fontSize: 58, fontWeight: 800 }}>
            {name}
          </div>
          <div style={{ display: "flex", fontSize: 28, color: "#b8c4d6" }}>
            {statusText}
          </div>
          {pool && (
            <div style={{ display: "flex", fontSize: 34, color: "#37ff1c" }}>
              {poolLabel}: {pool}
            </div>
          )}
        </div>
        <div style={{ display: "flex", fontSize: 22, color: "#9aa8bd" }}>
          {isSpanish ? "Datos públicos de la arena" : "Public arena stats"}
        </div>
      </div>
    ),
    { ...size },
  );
}

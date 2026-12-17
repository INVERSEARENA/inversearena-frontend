import type { Metadata } from "next";
import { getLocale } from "next-intl/server";
import { ArenaLobbyClient } from "@/features/arena-lobby/components/ArenaLobbyClient";

interface PageProps {
  params: Promise<{ id: string }>;
}

interface ArenaShareStats {
  arenaName?: string;
  currentPot?: number;
  playerCount?: number;
  maxPlayers?: number;
  currentRound?: number;
  stakeToken?: string;
  status?: string;
}

const API_BASE =
  process.env.NEXT_PUBLIC_API_BASE_URL ?? "http://localhost:4000";
const SITE_URL =
  process.env.NEXT_PUBLIC_SITE_URL?.replace(/\/$/, "") ||
  "https://app.inversearena.io";

function truncate(value: string, maxLength: number): string {
  const characters = Array.from(value);
  return characters.length > maxLength
    ? `${characters.slice(0, maxLength - 1).join("")}…`
    : value;
}

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { id } = await params;
  const locale = await getLocale();
  const isSpanish = locale === "es";
  let stats: ArenaShareStats | null = null;

  try {
    const response = await fetch(
      `${API_BASE}/api/arenas/${encodeURIComponent(id)}/stats`,
      { next: { revalidate: 60, tags: [`arena:${id}:stats`] } },
    );
    if (response.ok) stats = (await response.json()) as ArenaShareStats;
  } catch {
    // Keep share metadata useful when public arena stats are temporarily unavailable.
  }

  const name = truncate(
    stats?.arenaName?.trim() || `Arena ${id.slice(0, 12)}`,
    80,
  );
  const settled = stats?.status?.toLowerCase() === "settled";
  const title = `${name} | Inverse Arena`;
  const currentPot = stats?.currentPot;
  const pool =
    typeof currentPot === "number" && Number.isFinite(currentPot)
      ? `${currentPot} ${stats?.stakeToken ?? "XLM"}`
      : null;
  const description = stats
    ? isSpanish
      ? settled
        ? `Arena finalizada${pool ? ` con un pozo de ${pool}` : ""} tras ${stats.currentRound ?? 0} rondas.`
        : `Mira ${name}: ${stats.playerCount ?? 0}${stats.maxPlayers ? `/${stats.maxPlayers}` : ""} jugadores${pool ? `, pozo de ${pool}` : ""}.`
      : settled
        ? `Settled arena${pool ? ` with a ${pool} pool` : ""} after ${stats.currentRound ?? 0} rounds.`
        : `Watch ${name}: ${stats.playerCount ?? 0}${stats.maxPlayers ? `/${stats.maxPlayers}` : ""} players${pool ? `, ${pool} pool` : ""}.`
    : isSpanish
      ? "Mira esta arena de Inverse Arena."
      : "View this Inverse Arena.";
  const canonical = `${SITE_URL}/arena/${encodeURIComponent(id)}`;
  const image = `${canonical}/opengraph-image`;

  return {
    title,
    description,
    alternates: { canonical },
    openGraph: {
      title,
      description,
      url: canonical,
      type: "website",
      images: [{ url: image, width: 1200, height: 630, alt: title }],
    },
    twitter: {
      card: "summary_large_image",
      title,
      description,
      images: [image],
    },
  };
}

async function loadArenaLobbyData(arenaId: string) {
  const [statsResponse, participantsResponse] = await Promise.all([
    fetch(`${API_BASE}/api/arenas/${arenaId}/stats`, {
      next: { revalidate: 15, tags: [`arena:${arenaId}:stats`] },
    }),
    fetch(`${API_BASE}/api/arenas/${arenaId}/participants?limit=12&cursor=0`, {
      next: { revalidate: 5, tags: [`arena:${arenaId}:participants`] },
    }),
  ]);

  if (statsResponse.status === 404) {
    return {
      notFound: true,
      stats: null,
      participants: [],
      nextCursor: null,
    };
  }

  if (!statsResponse.ok) {
    throw new Error(`Failed to load arena stats (${statsResponse.status})`);
  }

  const stats = await statsResponse.json();

  const participantsData = participantsResponse.ok
    ? await participantsResponse.json()
    : { items: [], nextCursor: null as number | null };

  return {
    notFound: false,
    stats,
    participants: participantsData.items ?? [],
    nextCursor: participantsData.nextCursor ?? null,
  };
}

export default async function ArenaLobbyPage({ params }: PageProps) {
  const { id: arenaId } = await params;

  try {
    const { notFound, stats, participants, nextCursor } =
      await loadArenaLobbyData(arenaId);

    return (
      <ArenaLobbyClient
        arenaId={arenaId}
        initialStats={stats}
        initialParticipants={participants}
        initialNextCursor={nextCursor}
        notFound={notFound}
      />
    );
  } catch {
    return (
      <ArenaLobbyClient
        arenaId={arenaId}
        initialStats={null}
        initialParticipants={[]}
        initialNextCursor={null}
        notFound={false}
      />
    );
  }
}

export type NotificationLocale = "en" | "es";

type CatalogKey =
  | "round.resolved"
  | "rematch.available"
  | "digest.title"
  | "digest.body";

const catalogs: Record<NotificationLocale, Record<CatalogKey, string>> = {
  en: {
    "round.resolved": "Round {roundNumber} resolved — the next commit window is opening.",
    "rematch.available": "The host has started a rematch. Join before the deadline.",
    "digest.title": "Your Weekly Arena Digest",
    "digest.body": "{gamesPlayed} games played, {gamesWon} wins{unclaimed}",
  },
  es: {
    "round.resolved": "La ronda {roundNumber} se resolvió: se está abriendo la próxima ventana de confirmación.",
    "rematch.available": "El anfitrión inició una revancha. Únete antes de la fecha límite.",
    "digest.title": "Tu resumen semanal de arena",
    "digest.body": "{gamesPlayed} partidas jugadas, {gamesWon} victorias{unclaimed}",
  },
};

export function normalizeNotificationLocale(value: string | null | undefined): NotificationLocale {
  return value === "es" ? "es" : "en";
}

export function renderNotification(
  locale: NotificationLocale,
  key: CatalogKey,
  values: Record<string, string | number> = {},
): string {
  const template = catalogs[locale][key] ?? catalogs.en[key];
  return template.replace(/\{([A-Za-z0-9]+)\}/g, (_match, name: string) =>
    Object.prototype.hasOwnProperty.call(values, name) ? String(values[name]) : "",
  );
}

import type { EmailCategory, EmailLocale } from "../notificationPreferencesService";

/** What can be sent to a verified address. Holds no address, so it can be queued. */
export type EmailNotification =
  | { kind: "payout-ready"; arenaId: string }
  | { kind: "arena-starting"; arenaId: string; startsAt: string }
  | {
      kind: "weekly-digest";
      periodStart: string;
      periodEnd: string;
      gamesPlayed: number;
      gamesWon: number;
      winRate: number;
      netYieldEarned: string;
      unclaimedCount: number;
    };

export const CATEGORY_BY_KIND: Record<EmailNotification["kind"], EmailCategory> = {
  "payout-ready": "payout",
  "arena-starting": "round",
  "weekly-digest": "digest",
};

export interface RenderedEmail {
  subject: string;
  text: string;
  html: string;
}

interface Content {
  subject: string;
  paragraphs: string[];
  action: { label: string; url: string };
}

export function escapeHtml(value: string): string {
  const entities: Record<string, string> = {
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  };
  return value.replace(/[&<>"']/g, (char) => entities[char]!);
}

const INTL_LOCALE: Record<EmailLocale, string> = { en: "en-US", es: "es-ES" };

function formatDay(locale: EmailLocale, iso: string): string {
  return new Intl.DateTimeFormat(INTL_LOCALE[locale], {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(iso));
}

function formatTime(locale: EmailLocale, iso: string): string {
  return new Intl.DateTimeFormat(INTL_LOCALE[locale], {
    day: "numeric",
    month: "long",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "UTC",
    timeZoneName: "short",
  }).format(new Date(iso));
}

function shortId(id: string): string {
  return id.length > 12 ? `${id.slice(0, 6)}…${id.slice(-4)}` : id;
}

/** Categories as they read in "unsubscribe from ...". */
export const CATEGORY_LABELS: Record<EmailLocale, Record<EmailCategory, string>> = {
  en: {
    round: "arena and round emails",
    payout: "payout emails",
    elimination: "elimination emails",
    digest: "the weekly digest",
  },
  es: {
    round: "los correos de arenas y rondas",
    payout: "los correos de pagos",
    elimination: "los correos de eliminación",
    digest: "el resumen semanal",
  },
};

function notificationContent(
  notification: EmailNotification,
  locale: EmailLocale,
  webOrigin: string,
): Content {
  const es = locale === "es";
  switch (notification.kind) {
    case "payout-ready": {
      const arena = shortId(notification.arenaId);
      return {
        subject: es ? "Tu premio está listo para reclamar" : "Your prize is ready to claim",
        paragraphs: es
          ? [`Ganaste la arena ${arena}.`, "Conecta tu billetera y reclama tu premio."]
          : [`You won arena ${arena}.`, "Connect your wallet to claim your prize."],
        action: {
          label: es ? "Reclamar premio" : "Claim prize",
          url: `${webOrigin}/arena/${encodeURIComponent(notification.arenaId)}`,
        },
      };
    }
    case "arena-starting": {
      const arena = shortId(notification.arenaId);
      const time = formatTime(locale, notification.startsAt);
      return {
        subject: es ? "Tu arena está por comenzar" : "Your arena is about to start",
        paragraphs: es
          ? [`La arena ${arena} cierra su sala el ${time}.`, "Ten tu billetera lista para la primera ronda."]
          : [`The lobby of arena ${arena} closes at ${time}.`, "Have your wallet ready for the first round."],
        action: {
          label: es ? "Abrir arena" : "Open arena",
          url: `${webOrigin}/arena/${encodeURIComponent(notification.arenaId)}`,
        },
      };
    }
    case "weekly-digest": {
      const from = formatDay(locale, notification.periodStart);
      const to = formatDay(locale, notification.periodEnd);
      const { gamesPlayed, gamesWon, winRate, netYieldEarned, unclaimedCount } = notification;
      const paragraphs = es
        ? [
            `Tu semana en Inverse Arena, del ${from} al ${to}:`,
            `Partidas jugadas: ${gamesPlayed}`,
            `Victorias: ${gamesWon} (${winRate} %)`,
            `Ganancias: ${netYieldEarned}`,
          ]
        : [
            `Your week in Inverse Arena, ${from} to ${to}:`,
            `Games played: ${gamesPlayed}`,
            `Wins: ${gamesWon} (${winRate}%)`,
            `Earnings: ${netYieldEarned}`,
          ];
      if (unclaimedCount > 0) {
        paragraphs.push(
          es ? `Premios sin reclamar: ${unclaimedCount}` : `Unclaimed prizes: ${unclaimedCount}`,
        );
      }
      return {
        subject: es ? "Tu resumen semanal de Inverse Arena" : "Your weekly Inverse Arena digest",
        paragraphs,
        action: { label: es ? "Ver panel" : "Open dashboard", url: `${webOrigin}/dashboard` },
      };
    }
  }
}

function layout(
  locale: EmailLocale,
  { subject, paragraphs, action }: Content,
  footer: { text: string; link?: { label: string; url: string } },
): RenderedEmail {
  const footerText = footer.link
    ? `${footer.text}\n${footer.link.label}: ${footer.link.url}`
    : footer.text;
  const footerLink = footer.link
    ? ` <a href="${escapeHtml(footer.link.url)}">${escapeHtml(footer.link.label)}</a>`
    : "";
  return {
    subject,
    text: [...paragraphs, `${action.label}: ${action.url}`, `--\n${footerText}`].join("\n\n"),
    html: `<!doctype html>
<html lang="${locale}">
<head><meta charset="utf-8"><title>${escapeHtml(subject)}</title></head>
<body style="font-family:sans-serif;max-width:560px;margin:0 auto;padding:24px">
<h1 style="font-size:20px">${escapeHtml(subject)}</h1>
${paragraphs.map((paragraph) => `<p>${escapeHtml(paragraph)}</p>`).join("\n")}
<p><a href="${escapeHtml(action.url)}">${escapeHtml(action.label)}</a></p>
<hr>
<p style="font-size:12px;color:#555">${escapeHtml(footer.text)}${footerLink}</p>
</body>
</html>`,
  };
}

export function renderNotification(
  notification: EmailNotification,
  locale: EmailLocale,
  links: { webOrigin: string; unsubscribeUrl: string },
): RenderedEmail {
  const label = CATEGORY_LABELS[locale][CATEGORY_BY_KIND[notification.kind]];
  return layout(locale, notificationContent(notification, locale, links.webOrigin), {
    text:
      locale === "es"
        ? "Recibes este correo porque confirmaste esta dirección en Inverse Arena."
        : "You get this email because you confirmed this address with Inverse Arena.",
    link: {
      label: locale === "es" ? `Dejar de recibir ${label}` : `Unsubscribe from ${label}`,
      url: links.unsubscribeUrl,
    },
  });
}

export function renderVerification(
  locale: EmailLocale,
  input: { walletAddress: string; url: string; validHours: number },
): RenderedEmail {
  const wallet = shortId(input.walletAddress);
  const content: Content =
    locale === "es"
      ? {
          subject: "Confirma tu correo para Inverse Arena",
          paragraphs: [
            `La billetera ${wallet} pidió recibir notificaciones en esta dirección.`,
            `El enlace es válido durante ${input.validHours} horas.`,
          ],
          action: { label: "Confirmar correo", url: input.url },
        }
      : {
          subject: "Confirm your email for Inverse Arena",
          paragraphs: [
            `Wallet ${wallet} asked to receive notifications at this address.`,
            `The link is valid for ${input.validHours} hours.`,
          ],
          action: { label: "Confirm email", url: input.url },
        };
  return layout(locale, content, {
    text:
      locale === "es"
        ? "Si no fuiste tú, ignora este correo. No recibirás otros."
        : "If this was not you, ignore this email. You will not get any others.",
  });
}

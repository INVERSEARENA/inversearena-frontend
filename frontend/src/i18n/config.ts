import { isPseudoLocaleEnabled, PSEUDO_LOCALE } from "./pseudoLocale";

/**
 * i18n runtime configuration (#1575, #1964).
 *
 * The app ships locale *detection* rather than locale *routing*: the active
 * locale is resolved server-side from the `NEXT_LOCALE` cookie (seeded from
 * `Accept-Language` by src/proxy.ts) so server and client always agree —
 * no hydration mismatches. The switcher writes the cookie and refreshes.
 *
 * In development and test builds only, the `en-XA` pseudo-locale can also be
 * activated via `NEXT_LOCALE=en-XA` or `Accept-Language: en-XA` to surface
 * hardcoded strings and layout overflow.
 */
export const LOCALES = ["en", "es"] as const;
// #1777: per-route message namespace catalogs are tracked separately.

export { PSEUDO_LOCALE, isPseudoLocaleEnabled };

export type Locale = (typeof LOCALES)[number];
export type RuntimeLocale = Locale | typeof PSEUDO_LOCALE;

export const DEFAULT_LOCALE: Locale = "en";

/** Cookie that persists the explicit user choice. */
export const LOCALE_COOKIE = "NEXT_LOCALE";

export function getAvailableLocales(
  env: Record<string, string | undefined> = process.env,
): readonly RuntimeLocale[] {
  return isPseudoLocaleEnabled(env) ? [...LOCALES, PSEUDO_LOCALE] : LOCALES;
}

export function isLocale(value: unknown): value is Locale {
  return typeof value === "string" && (LOCALES as readonly string[]).includes(value);
}

export function isRuntimeLocale(
  value: unknown,
  env: Record<string, string | undefined> = process.env,
): value is RuntimeLocale {
  if (isLocale(value)) return true;
  return value === PSEUDO_LOCALE && isPseudoLocaleEnabled(env);
}

/** Best supported locale for a raw `Accept-Language` header value. */
export function negotiateLocale(
  acceptLanguage: string | null | undefined,
  env: Record<string, string | undefined> = process.env,
): RuntimeLocale {
  if (!acceptLanguage) return DEFAULT_LOCALE;
  const pseudoAllowed = isPseudoLocaleEnabled(env);
  const candidates = acceptLanguage
    .split(",")
    .map((part) => {
      const [tag = "", ...params] = part.trim().split(";");
      const qParam = params.find((p) => p.trim().startsWith("q="));
      const q = qParam ? Number.parseFloat(qParam.trim().slice(2)) : 1;
      return { tag: tag.trim().toLowerCase(), q: Number.isFinite(q) ? q : 0 };
    })
    .filter((c) => c.tag.length > 0)
    .sort((a, b) => b.q - a.q);

  for (const { tag } of candidates) {
    if (tag === PSEUDO_LOCALE.toLowerCase()) {
      if (pseudoAllowed) return PSEUDO_LOCALE;
      continue;
    }
    const base = tag.split("-")[0];
    if (isLocale(base)) return base;
  }
  return DEFAULT_LOCALE;
}

/**
 * Resolve the locale from the persisted cookie, falling back to
 * `Accept-Language` and finally the default. Used by the root layout and
 * `getRequestConfig` so both sides of the render agree.
 */
export function resolveLocale(
  cookieValue: string | null | undefined,
  acceptLanguage?: string | null,
  env: Record<string, string | undefined> = process.env,
): RuntimeLocale {
  if (isRuntimeLocale(cookieValue, env)) return cookieValue;
  return negotiateLocale(acceptLanguage, env);
}

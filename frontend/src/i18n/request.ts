import { getRequestConfig } from "next-intl/server";
import { cookies, headers } from "next/headers";
import {
  DEFAULT_LOCALE,
  LOCALE_COOKIE,
  PSEUDO_LOCALE,
  isPseudoLocaleEnabled,
  isRuntimeLocale,
  resolveLocale,
} from "./config";
import { generatePseudoCatalog } from "./pseudoLocale";

/**
 * next-intl server config (#1575, #1964). Locale comes from the same cookie the
 * client switcher writes; with no cookie we fall back to `Accept-Language`
 * then the default. Both paths run on the server, so `NextIntlClientProvider`
 * and `<html lang>` always receive the same value — no hydration drift.
 *
 * When `en-XA` is requested in development/test, messages are generated on the
 * fly from `en.json` so the pseudo-locale is never bundled into production.
 */
export default getRequestConfig(async () => {
  const cookieStore = await cookies();
  const headerStore = await headers();
  const cookieLocale = cookieStore.get(LOCALE_COOKIE)?.value;
  const locale = isRuntimeLocale(cookieLocale)
    ? cookieLocale
    : resolveLocale(null, headerStore.get("accept-language")) || DEFAULT_LOCALE;

  if (locale === PSEUDO_LOCALE && isPseudoLocaleEnabled()) {
    const enMessages = (await import("./messages/en.json")).default;
    return {
      locale,
      messages: generatePseudoCatalog(enMessages),
    };
  }

  return {
    locale,
    messages: (await import(`./messages/${locale}.json`)).default,
  };
});

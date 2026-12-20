import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  getAvailableLocales,
  isRuntimeLocale,
  negotiateLocale,
  PSEUDO_LOCALE,
  resolveLocale,
} from "../config";
import { parseIcuMessage, validateCatalogCompleteness } from "../icuValidator";
import {
  generatePseudoCatalog,
  isPseudoLocaleEnabled,
  pseudoLocalizeString,
} from "../pseudoLocale";

const messagesDir = join(__dirname, "..", "messages");
const enCatalog = JSON.parse(readFileSync(join(messagesDir, "en.json"), "utf8")) as Record<
  string,
  unknown
>;
const esCatalog = JSON.parse(readFileSync(join(messagesDir, "es.json"), "utf8")) as Record<
  string,
  unknown
>;

describe("i18n ICU validation & catalog completeness (#1964)", () => {
  it("validates well-formed ICU messages including simple, plural, and select", () => {
    const simple = parseIcuMessage("ARENA #{arenaId}: {currentPlayers} / {requiredPlayers}");
    expect(simple.valid).toBe(true);
    expect(simple.placeholders).toEqual({
      arenaId: "simple",
      currentPlayers: "simple",
      requiredPlayers: "simple",
    });

    const plural = parseIcuMessage(
      "{count, plural, =0 {No players} one {# player} other {# players}}",
    );
    expect(plural.valid).toBe(true);
    expect(plural.placeholders).toEqual({ count: "plural" });

    const select = parseIcuMessage(
      "{role, select, host {Host {name}} other {Player {name}}}",
    );
    expect(select.valid).toBe(true);
    expect(select.placeholders).toEqual({ role: "select", name: "simple" });
  });

  it("rejects malformed ICU messages (unbalanced braces, missing other, bad type)", () => {
    expect(parseIcuMessage("Unclosed {arenaId").valid).toBe(false);
    expect(parseIcuMessage("Stray } brace").valid).toBe(false);
    expect(parseIcuMessage("{count, plural, one {# item}}").valid).toBe(false);
    expect(parseIcuMessage("{x, bogusType, foo}").valid).toBe(false);
  });

  it("validates en.json and es.json parity and placeholder alignment", () => {
    const report = validateCatalogCompleteness({
      catalogs: { en: enCatalog, es: esCatalog },
    });
    expect(report.ok).toBe(true);
    expect(report.errors).toEqual([]);
    expect(report.totalKeys).toBeGreaterThan(50);
  });

  it("detects missing keys, extra keys, placeholder mismatches, and unused keys", () => {
    const report = validateCatalogCompleteness({
      catalogs: {
        en: {
          common: {
            greeting: "Hello {name}",
            unusedKey: "Never referenced",
            dynamicKey: "Dynamic item",
          },
        },
        es: {
          common: {
            greeting: "Hola {wrongName}",
            extraKey: "Extra",
            dynamicKey: "Elemento dinámico",
          },
        },
      },
      usedKeys: new Set(["common.greeting"]),
      dynamicAllowlist: ["common.dynamicKey"],
    });

    expect(report.ok).toBe(false);
    expect(report.errors.some((e) => e.includes('missing ICU placeholder "{name}"'))).toBe(true);
    expect(report.errors.some((e) => e.includes('unexpected ICU placeholder "{wrongName}"'))).toBe(
      true,
    );
    expect(report.errors.some((e) => e.includes("[es] missing key: common.unusedKey"))).toBe(true);
    expect(report.errors.some((e) => e.includes("[es] key not present in en: common.extraKey"))).toBe(
      true,
    );
    expect(report.unusedKeys).toEqual(["common.unusedKey"]);
  });
});

describe("en-XA pseudo-locale (#1964)", () => {
  it("accents visible text, expands length by ~40%, and preserves ICU placeholders & HTML tags", () => {
    const plain = "Deploy new arena instance to Soroban network";
    const pseudoPlain = pseudoLocalizeString(plain);
    expect(pseudoPlain.startsWith("[")).toBe(true);
    expect(pseudoPlain.endsWith("]")).toBe(true);
    expect(pseudoPlain.length).toBeGreaterThanOrEqual(Math.ceil(plain.length * 1.4));

    const input =
      "Arena #{arenaId} — <strong>Join</strong> {count, plural, one {# player} other {# players}}";
    const out = pseudoLocalizeString(input);

    expect(out.startsWith("[")).toBe(true);
    expect(out.endsWith("]")).toBe(true);
    expect(out).toContain("{arenaId}");
    expect(out).toContain("<strong>");
    expect(out).toContain("</strong>");
    expect(out).toContain("{count, plural,");

    // Pseudo-localized output must remain valid ICU with identical placeholders.
    const parsed = parseIcuMessage(out);
    expect(parsed.valid).toBe(true);
    expect(parsed.placeholders).toEqual({ arenaId: "simple", count: "plural" });
  });

  it("generates a full valid ICU catalog from en.json", () => {
    const pseudo = generatePseudoCatalog(enCatalog);
    const report = validateCatalogCompleteness({
      catalogs: { en: enCatalog, [PSEUDO_LOCALE]: pseudo },
    });
    expect(report.ok).toBe(true);
    expect(report.errors).toEqual([]);
  });

  it("enables en-XA in dev/test and blocks it in production unless explicitly opted in", () => {
    const devEnv = { NODE_ENV: "development" };
    const prodEnv = { NODE_ENV: "production" };
    const prodOptIn = { NODE_ENV: "production", NEXT_PUBLIC_ENABLE_PSEUDO_LOCALE: "1" };

    expect(isPseudoLocaleEnabled(devEnv)).toBe(true);
    expect(isRuntimeLocale("en-XA", devEnv)).toBe(true);
    expect(resolveLocale("en-XA", null, devEnv)).toBe("en-XA");
    expect(negotiateLocale("en-XA,en;q=0.8", devEnv)).toBe("en-XA");
    expect(getAvailableLocales(devEnv)).toContain("en-XA");

    expect(isPseudoLocaleEnabled(prodEnv)).toBe(false);
    expect(isRuntimeLocale("en-XA", prodEnv)).toBe(false);
    expect(resolveLocale("en-XA", null, prodEnv)).toBe("en");
    expect(negotiateLocale("en-XA,es;q=0.8", prodEnv)).toBe("es");
    expect(getAvailableLocales(prodEnv)).toEqual(["en", "es"]);

    expect(isPseudoLocaleEnabled(prodOptIn)).toBe(true);
  });
});

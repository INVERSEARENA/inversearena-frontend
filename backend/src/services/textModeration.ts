import { env } from "../config/env";

const BUILT_IN_BLOCK_LIST = [
  "admin",
  "administrator",
  "moderator",
  "support",
  "inversearena",
  "system",
  "null",
  "undefined",
  "root",
  "fuck",
  "shit",
  "ass",
  "bitch",
  "cunt",
  "nigger",
  "nigga",
  "faggot",
  "scam",
  "phishing",
];

const CONFUSABLES: Record<string, string> = {
  "а": "a", "е": "e", "о": "o", "р": "p", "с": "c", "х": "x", "у": "y", "і": "i", "ј": "j", "ѕ": "s",
  "Α": "A", "Β": "B", "Ε": "E", "Ζ": "Z", "Η": "H", "Ι": "I", "Κ": "K", "Μ": "M", "Ν": "N", "Ο": "O", "Ρ": "P", "Τ": "T", "Υ": "Y", "Χ": "X",
  "α": "a", "β": "b", "ε": "e", "ζ": "z", "η": "n", "ι": "i", "κ": "k", "μ": "m", "ν": "v", "ο": "o", "ρ": "p", "τ": "t", "υ": "u", "χ": "x",
  "０": "0", "１": "1", "２": "2", "３": "3", "４": "4", "５": "5", "６": "6", "７": "7", "８": "8", "９": "9",
  "Ⅰ": "I", "Ⅱ": "II", "Ⅲ": "III", "K": "K", "ℓ": "l", "№": "No",
};

function blockList(): Set<string> {
  const extra = (env.ALIAS_BLOCK_LIST ?? "")
    .split(",")
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
  return new Set([...BUILT_IN_BLOCK_LIST, ...extra]);
}

export function normalizeModeratedText(value: string): string {
  const normalized = value.normalize("NFKC").replace(/[\u200B-\u200D\uFEFF]/g, "");
  return Array.from(normalized)
    .map((char) => CONFUSABLES[char] ?? char)
    .join("")
    .trim()
    .replace(/\s+/g, " ");
}

export function moderationKey(value: string): string {
  return normalizeModeratedText(value).toLowerCase();
}

export function isModeratedTextBlocked(value: string): boolean {
  const normalized = moderationKey(value);
  if (!normalized) return true;
  for (const word of blockList()) {
    if (normalized === word || normalized.includes(`${word} `) || normalized.includes(` ${word}`) || normalized.includes(`-${word}`) || normalized.includes(`${word}-`)) {
      return true;
    }
  }
  return false;
}

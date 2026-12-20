/**
 * Custom ESLint rule `i18n/no-literal-string` (#1964).
 *
 * Flags hardcoded user-facing literal strings in JSX text and selected
 * user-visible attributes (`placeholder`, `title`, `aria-label`, `alt`) so
 * components route copy through `next-intl` translation keys.
 */

const USER_FACING_ATTRS = new Set(["placeholder", "title", "aria-label", "alt"]);

function isIgnorableText(raw, ignorePatterns) {
  const trimmed = raw.trim();
  if (!trimmed) return true;
  // Pure numbers, punctuation, symbols, currency/units, or emojis without letters.
  if (!/\p{L}/u.test(trimmed)) return true;
  // Single-character symbol/letter badges (e.g. "X", "v").
  if (trimmed.length === 1) return true;
  for (const pattern of ignorePatterns) {
    if (pattern.test(trimmed)) return true;
  }
  return false;
}

export const noLiteralStringRule = {
  meta: {
    type: "suggestion",
    docs: {
      description: "Disallow hardcoded user-facing literal strings in JSX; use next-intl t() instead.",
    },
    schema: [
      {
        type: "object",
        properties: {
          ignore: {
            type: "array",
            items: { type: "string" },
          },
        },
        additionalProperties: false,
      },
    ],
    messages: {
      literalText: 'Hardcoded JSX text "{{text}}" should use a next-intl translation key.',
      literalAttr: 'Hardcoded JSX attribute {{attr}}="{{text}}" should use a next-intl translation key.',
    },
  },
  create(context) {
    const option = context.options[0] ?? {};
    const ignorePatterns = (option.ignore ?? []).map((src) => new RegExp(src));

    return {
      JSXText(node) {
        if (isIgnorableText(node.value, ignorePatterns)) return;
        context.report({
          node,
          messageId: "literalText",
          data: { text: node.value.trim().slice(0, 60) },
        });
      },
      JSXAttribute(node) {
        const attrName =
          node.name?.type === "JSXIdentifier" ? node.name.name : null;
        if (!attrName || !USER_FACING_ATTRS.has(attrName)) return;
        if (node.value?.type === "Literal" && typeof node.value.value === "string") {
          if (isIgnorableText(node.value.value, ignorePatterns)) return;
          context.report({
            node: node.value,
            messageId: "literalAttr",
            data: {
              attr: attrName,
              text: node.value.value.trim().slice(0, 60),
            },
          });
        }
      },
    };
  },
};

export const i18nEslintPlugin = {
  rules: {
    "no-literal-string": noLiteralStringRule,
  },
};

export default i18nEslintPlugin;

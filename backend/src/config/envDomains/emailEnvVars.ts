import { z } from "zod";
import type { EnvVarSpec } from "../envSpec";
import { rateLimit, text, url } from "../envSpec";

const section = "Email";

export const emailEnvVars = {
  EMAIL_PROVIDER: {
    section,
    description: "How email is sent. Email notifications are disabled when unset.",
    schema: z.enum(["smtp", "resend"]),
  },
  EMAIL_FROM: {
    section,
    description: "Sender, as `address` or `Name <address>`. Required with EMAIL_PROVIDER.",
    schema: text,
  },
  EMAIL_LINK_ORIGIN: {
    section,
    description:
      "Public origin of this API, used in verification and unsubscribe links. Required with EMAIL_PROVIDER.",
    schema: url,
  },
  EMAIL_TOKEN_SECRET: {
    section,
    description:
      "Signs unsubscribe links and hashes undeliverable addresses. Changing it breaks links already sent and forgets which addresses bounced. Required with EMAIL_PROVIDER. Generate with `openssl rand -hex 32`.",
    secret: true,
    schema: z.string().min(32, "must be at least 32 characters"),
  },
  EMAIL_SMTP_URL: {
    section,
    description: "Server for EMAIL_PROVIDER=smtp, as `smtps://user:password@host:465`.",
    secret: true,
    schema: z.string().regex(/^smtps?:\/\//, "must start with smtp:// or smtps://"),
  },
  EMAIL_RESEND_API_KEY: {
    section,
    description: "API key for EMAIL_PROVIDER=resend.",
    secret: true,
    schema: text,
  },
  EMAIL_WEBHOOK_SECRET: {
    section,
    description:
      "Signing secret (`whsec_...`) of the bounce and complaint webhook, POST /api/webhooks/email. The webhook answers 503 when unset.",
    secret: true,
    schema: z.string().regex(/^whsec_[A-Za-z0-9+/]+=*$/, "must be whsec_ followed by base64"),
  },
  EMAIL_DIGEST_CRON: {
    section,
    description: "When the weekly digest is sent, as a cron expression in UTC.",
    default: "0 9 * * 1",
    schema: text,
  },
  ...rateLimit("email verification messages, per user and per address", "EMAIL_VERIFICATION", 5, 3600),
} satisfies Record<string, EnvVarSpec>;

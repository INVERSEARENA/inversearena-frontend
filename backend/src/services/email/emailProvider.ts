import nodemailer, { type Transporter } from "nodemailer";
import { env } from "../../config/env";

/** A rendered message for one recipient. */
export interface OutgoingEmail {
  to: string;
  subject: string;
  text: string;
  html: string;
  headers?: Record<string, string>;
  /** Same key, same message: lets the provider drop a repeated send. */
  idempotencyKey: string;
}

/** Transport adapter. `send` resolves once the provider has accepted the message. */
export interface EmailProvider {
  readonly name: string;
  /** @throws EmailProviderError */
  send(email: OutgoingEmail): Promise<void>;
}

/**
 * - `temporary`: outage, timeout or throttling; try again later.
 * - `recipient`: the address does not exist or refuses mail for good.
 * - `rejected`: this message or our configuration is at fault.
 */
export type EmailFailureKind = "temporary" | "recipient" | "rejected";

export class EmailProviderError extends Error {
  constructor(
    readonly kind: EmailFailureKind,
    message: string,
  ) {
    super(message);
    this.name = "EmailProviderError";
  }
}

const SEND_TIMEOUT_MS = 15_000;

interface SmtpError extends Error {
  code?: string;
  responseCode?: number;
  response?: string;
}

/** Enhanced status codes (RFC 3463) that say the mailbox itself is the problem. */
const BAD_MAILBOX = /\b5\.1\.(1|2|3|6|10)\b|\b5\.2\.1\b/;

export class SmtpEmailProvider implements EmailProvider {
  readonly name = "smtp";
  private readonly transport: Pick<Transporter, "sendMail">;

  constructor(
    private readonly from: string,
    server: string | Pick<Transporter, "sendMail">,
  ) {
    this.transport =
      typeof server === "string"
        ? nodemailer.createTransport({
            url: server,
            connectionTimeout: SEND_TIMEOUT_MS,
            greetingTimeout: SEND_TIMEOUT_MS,
            socketTimeout: SEND_TIMEOUT_MS,
          })
        : server;
  }

  async send(email: OutgoingEmail): Promise<void> {
    const domain = /@([^\s>]+)>?\s*$/.exec(this.from)?.[1] ?? "localhost";
    try {
      await this.transport.sendMail({
        from: this.from,
        to: email.to,
        subject: email.subject,
        text: email.text,
        html: email.html,
        ...(email.headers ? { headers: email.headers } : {}),
        // SMTP has no idempotency keys; a stable id lets mail clients and
        // some relays drop the duplicate.
        messageId: `<${email.idempotencyKey}@${domain}>`,
      });
    } catch (error) {
      const { code, responseCode, response, message } = error as SmtpError;
      // The server's reply can quote the address, so it is not passed on.
      const summary = `SMTP send failed (${responseCode ?? code ?? "unknown"})`;
      const permanent = responseCode !== undefined && responseCode >= 500;
      if (permanent && BAD_MAILBOX.test(response ?? message)) {
        throw new EmailProviderError("recipient", summary);
      }
      // Wrong credentials are an operator's mistake: keep the mail queued
      // until they are fixed.
      throw new EmailProviderError(permanent && code !== "EAUTH" ? "rejected" : "temporary", summary);
    }
  }
}

/** https://resend.com/docs/api-reference/emails/send-email */
export class ResendEmailProvider implements EmailProvider {
  readonly name = "resend";

  constructor(
    private readonly from: string,
    private readonly apiKey: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async send(email: OutgoingEmail): Promise<void> {
    let response: Response;
    try {
      response = await this.fetchImpl("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          "Content-Type": "application/json",
          "Idempotency-Key": email.idempotencyKey,
        },
        body: JSON.stringify({
          from: this.from,
          to: [email.to],
          subject: email.subject,
          text: email.text,
          html: email.html,
          headers: email.headers,
        }),
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      });
    } catch {
      throw new EmailProviderError("temporary", "Resend could not be reached");
    }
    // The body is not needed; release the connection.
    await response.body?.cancel().catch(() => undefined);
    if (response.ok) return;
    // Bad recipients are reported later, through the webhook. 400 and 422 mean
    // this message is malformed; a bad key or quota is fixable on our side.
    const malformed = response.status === 400 || response.status === 422;
    throw new EmailProviderError(
      malformed ? "rejected" : "temporary",
      `Resend responded with status ${response.status}`,
    );
  }
}

export interface EmailConfig {
  provider: EmailProvider;
  /** Origin of the API, without a trailing slash. */
  linkOrigin: string;
  /** Origin of the web app, without a trailing slash. */
  webOrigin: string;
  tokenSecret: string;
}

/**
 * The configured email setup, or null when EMAIL_PROVIDER is unset.
 * @throws when it is set but something it needs is missing.
 */
export function emailConfigFromEnv(): EmailConfig | null {
  const provider = env.EMAIL_PROVIDER;
  if (!provider) return null;
  const need = (
    name:
      | "EMAIL_FROM"
      | "EMAIL_LINK_ORIGIN"
      | "EMAIL_TOKEN_SECRET"
      | "EMAIL_SMTP_URL"
      | "EMAIL_RESEND_API_KEY",
  ): string => {
    const value = env[name];
    if (!value) throw new Error(`${name} is required when EMAIL_PROVIDER=${provider}`);
    return value;
  };
  const from = need("EMAIL_FROM");
  return {
    provider:
      provider === "smtp"
        ? new SmtpEmailProvider(from, need("EMAIL_SMTP_URL"))
        : new ResendEmailProvider(from, need("EMAIL_RESEND_API_KEY")),
    linkOrigin: need("EMAIL_LINK_ORIGIN").replace(/\/+$/, ""),
    webOrigin: (env.PUBLIC_WEB_ORIGIN ?? "https://app.inversearena.com").replace(/\/+$/, ""),
    tokenSecret: need("EMAIL_TOKEN_SECRET"),
  };
}

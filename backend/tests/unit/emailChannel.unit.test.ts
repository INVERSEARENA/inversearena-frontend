import { createHmac } from "node:crypto";
import express from "express";
import request from "supertest";
import { EmailChannel } from "../../src/services/email/emailChannel";
import type { EmailNotifier } from "../../src/services/email/emailNotifier";
import {
  EmailProviderError,
  ResendEmailProvider,
  SmtpEmailProvider,
  emailConfigFromEnv,
  type OutgoingEmail,
} from "../../src/services/email/emailProvider";
import {
  renderNotification,
  renderVerification,
  type EmailNotification,
} from "../../src/services/email/emailTemplates";
import {
  createUnsubscribeToken,
  parseUnsubscribeToken,
  verifyWebhook,
} from "../../src/services/email/emailTokens";
import { createEmailRouter } from "../../src/routes/email";
import { errorHandler } from "../../src/middleware/errorHandler";
import { EmailJob } from "../../src/queues/emailQueue";

const SECRET = "test-token-secret-that-is-32-chars!!";
const LINKS = { webOrigin: "https://app.example", unsubscribeUrl: "https://api.example/api/unsubscribe/t" };
const EMAIL: OutgoingEmail = {
  to: "player@example.com",
  subject: "Hi",
  text: "Hi",
  html: "<p>Hi</p>",
  headers: { "List-Unsubscribe": "<https://api.example/u>" },
  idempotencyKey: "key-1",
};
const NOTIFICATIONS: EmailNotification[] = [
  { kind: "payout-ready", arenaId: "arena-1" },
  { kind: "arena-starting", arenaId: "arena-1", startsAt: "2026-12-20T18:30:00.000Z" },
  {
    kind: "weekly-digest",
    periodStart: "2026-12-07T09:00:00.000Z",
    periodEnd: "2026-12-14T09:00:00.000Z",
    gamesPlayed: 5,
    gamesWon: 2,
    winRate: 40,
    netYieldEarned: "15.50",
    unclaimedCount: 1,
  },
];

// The routes are given fakes; nothing here may open a database connection.
jest.mock("../../src/db/prisma", () => ({ prisma: {} }));

describe("email templates", () => {
  it.each(NOTIFICATIONS)("renders $kind in English and Spanish with an unsubscribe link", (notification) => {
    const en = renderNotification(notification, "en", LINKS);
    const es = renderNotification(notification, "es", LINKS);
    expect(en.subject).not.toBe(es.subject);
    expect(es.html).toContain('lang="es"');
    for (const email of [en, es]) {
      expect(email.text).toContain(LINKS.unsubscribeUrl);
      expect(email.html).toContain(LINKS.unsubscribeUrl);
      expect(email.text).toContain(LINKS.webOrigin);
    }
  });

  it("shows times in UTC and the digest's numbers", () => {
    expect(renderNotification(NOTIFICATIONS[1]!, "en", LINKS).text).toMatch(/December 20.*06:30 PM UTC/);
    const digest = renderNotification(NOTIFICATIONS[2]!, "es", LINKS).text;
    expect(digest).toContain("7 de diciembre de 2026");
    expect(digest).toContain("Victorias: 2 (40 %)");
    expect(digest).toContain("Premios sin reclamar: 1");
  });

  it("escapes values in HTML and encodes them in links", () => {
    const { html } = renderNotification({ kind: "payout-ready", arenaId: '"><b>' }, "en", LINKS);
    expect(html).not.toContain("<b>");
  });

  it("offers no unsubscribe link on the verification message", () => {
    const input = { walletAddress: "GABC", url: "https://api.example/v", validHours: 24 };
    expect(renderVerification("en", input).text).toContain(input.url);
    expect(renderVerification("es", input).text).not.toMatch(/Dejar de recibir/);
  });
});

describe("email tokens", () => {
  it("accepts only unsubscribe tokens it signed, for their own category and user", () => {
    const token = createUnsubscribeToken(SECRET, "user-1", "payout");
    expect(parseUnsubscribeToken(SECRET, token)).toEqual({ userId: "user-1", category: "payout" });
    expect(parseUnsubscribeToken(`${SECRET}x`, token)).toBeNull();
    expect(parseUnsubscribeToken(SECRET, token.replace("payout", "digest"))).toBeNull();
    expect(parseUnsubscribeToken(SECRET, token.replace("user-1", "user-2"))).toBeNull();
    expect(parseUnsubscribeToken(SECRET, "")).toBeNull();
  });

  it("checks webhook signatures and their age", () => {
    const key = Buffer.from("webhook-key");
    const secret = `whsec_${key.toString("base64")}`;
    const body = Buffer.from("{}");
    const now = 1_800_000_000_000;
    const timestamp = String(now / 1000);
    const signature = `v1,${createHmac("sha256", key).update(`id.${timestamp}.{}`).digest("base64")}`;
    const headers = { id: "id", timestamp, signature };
    expect(verifyWebhook(secret, headers, body, now)).toBe(true);
    expect(verifyWebhook(secret, { ...headers, signature: `v1,AAAA ${signature}` }, body, now)).toBe(true);
    expect(verifyWebhook(secret, headers, Buffer.from("{ }"), now)).toBe(false);
    expect(verifyWebhook(secret, headers, body, now + 301_000)).toBe(false);
    expect(verifyWebhook(secret, { ...headers, signature: undefined }, body, now)).toBe(false);
  });
});

describe("email providers", () => {
  const kindOf = (send: Promise<void>) =>
    send.then(
      () => "sent",
      (error: unknown) => (error as EmailProviderError).kind,
    );

  it("sends through Resend with an idempotency key and classifies failures", async () => {
    const respond = (status: number) => jest.fn().mockResolvedValue(new Response("{}", { status }));
    const send = (fetchImpl: jest.Mock) =>
      kindOf(new ResendEmailProvider("Arena <a@example.com>", "re_key", fetchImpl).send(EMAIL));

    const ok = respond(200);
    expect(await send(ok)).toBe("sent");
    const [url, init] = ok.mock.calls[0];
    expect(url).toBe("https://api.resend.com/emails");
    expect(init.headers).toMatchObject({ Authorization: "Bearer re_key", "Idempotency-Key": "key-1" });
    expect(JSON.parse(init.body)).toMatchObject({ to: [EMAIL.to], headers: EMAIL.headers });

    expect(await send(respond(503))).toBe("temporary");
    expect(await send(respond(429))).toBe("temporary");
    expect(await send(respond(422))).toBe("rejected");
    expect(await send(jest.fn().mockRejectedValue(new TypeError("fetch failed")))).toBe("temporary");
  });

  it("sends through SMTP and classifies failures", async () => {
    const send = (sendMail: jest.Mock) =>
      kindOf(new SmtpEmailProvider("Arena <a@example.com>", { sendMail }).send(EMAIL));
    const fail = (fields: object) => jest.fn().mockRejectedValue(Object.assign(new Error("smtp"), fields));

    const ok = jest.fn().mockResolvedValue({});
    expect(await send(ok)).toBe("sent");
    expect(ok).toHaveBeenCalledWith(
      expect.objectContaining({ to: EMAIL.to, headers: EMAIL.headers, messageId: "<key-1@example.com>" }),
    );

    expect(await send(fail({ code: "ETIMEDOUT" }))).toBe("temporary");
    expect(await send(fail({ responseCode: 451, response: "451 4.7.1 try later" }))).toBe("temporary");
    expect(await send(fail({ responseCode: 550, response: "550 5.1.1 no such user" }))).toBe("recipient");
    expect(await send(fail({ responseCode: 550, response: "550 5.7.1 blocked as spam" }))).toBe("rejected");
    expect(await send(fail({ code: "EAUTH", responseCode: 535, response: "535 5.7.8 bad login" }))).toBe("temporary");
  });

  it("is off without EMAIL_PROVIDER and names what is missing with it", () => {
    expect(emailConfigFromEnv()).toBeNull();
    process.env.EMAIL_PROVIDER = "smtp";
    try {
      expect(() => emailConfigFromEnv()).toThrow("EMAIL_FROM is required when EMAIL_PROVIDER=smtp");
    } finally {
      delete process.env.EMAIL_PROVIDER;
    }
  });
});

describe("EmailChannel", () => {
  const subscription = { userId: "user-1", address: EMAIL.to, locale: "en" as const, verified: true };
  const channelWith = (send: jest.Mock) =>
    new EmailChannel({
      provider: { name: "fake", send },
      linkOrigin: "https://api.example",
      webOrigin: "https://app.example",
      tokenSecret: SECRET,
    });

  it("sends with RFC 8058 one-click headers for the notification's category", async () => {
    const send = jest.fn().mockResolvedValue(undefined);
    const message = { notification: NOTIFICATIONS[0]!, dedupeKey: "k" };
    expect(await channelWith(send).send(subscription, message)).toBe("sent");
    const email: OutgoingEmail = send.mock.calls[0][0];
    expect(email.headers!["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
    const token = /^<https:\/\/api\.example\/api\/unsubscribe\/(.+)>$/.exec(email.headers!["List-Unsubscribe"]!)![1]!;
    expect(parseUnsubscribeToken(SECRET, token)).toEqual({ userId: "user-1", category: "payout" });
  });

  it("refuses unverified addresses and maps provider errors", async () => {
    const channel = channelWith(jest.fn().mockRejectedValue(new EmailProviderError("recipient", "gone")));
    expect(() => channel.validateSubscription({ ...subscription, verified: false })).toThrow(/not verified/);
    expect(await channel.send(subscription, { notification: NOTIFICATIONS[0]!, dedupeKey: "k" })).toBe("expired");
    expect(channel.mapError(new EmailProviderError("temporary", "down")).retryable).toBe(true);
    expect(channel.mapError(new EmailProviderError("rejected", "bad")).retryable).toBe(false);
  });
});

describe("email routes", () => {
  const key = Buffer.from("webhook-key");
  const addresses = {
    requestVerification: jest.fn(),
    verify: jest.fn(),
    unsubscribe: jest.fn(),
    unsubscribeCategory: jest.fn(),
    suppress: jest.fn().mockResolvedValue(undefined),
  };
  const app = express();
  app.use(
    express.json({
      verify: (req, _res, buf) => {
        (req as express.Request).rawBody = Buffer.from(buf);
      },
    }),
  );
  app.use(
    "/api",
    createEmailRouter(
      (req, _res, next) => {
        req.user = { id: "mongo-id", walletAddress: "GWALLET", jti: "jti" };
        next();
      },
      { addresses: () => addresses as never, resolveUserId: async (wallet) => `pg:${wallet}` },
    ),
  );
  app.use(errorHandler);

  beforeEach(() => jest.clearAllMocks());
  afterEach(() => {
    delete process.env.EMAIL_WEBHOOK_SECRET;
  });

  it("adds an address for the wallet's Postgres user and reports the rate limit", async () => {
    addresses.requestVerification.mockResolvedValueOnce({ status: "pending" });
    const ok = await request(app).post("/api/users/me/email").send({ email: "a@example.com", locale: "es" });
    expect([ok.status, ok.body]).toEqual([202, { status: "pending" }]);
    expect(addresses.requestVerification).toHaveBeenCalledWith("pg:GWALLET", { email: "a@example.com", locale: "es" });

    addresses.requestVerification.mockResolvedValueOnce({ status: "pending", retryAfterSeconds: 60 });
    const limited = await request(app).post("/api/users/me/email").send({ email: "a@example.com" });
    expect([limited.status, limited.headers["retry-after"]]).toEqual([429, "60"]);

    expect((await request(app).post("/api/users/me/email").send({ email: "nope" })).status).toBe(400);
  });

  it("changes nothing when a link is merely opened", async () => {
    addresses.unsubscribeCategory.mockReturnValue("digest");
    const unsubscribe = await request(app).get("/api/unsubscribe/token");
    const verify = await request(app).get("/api/email/verify/token");
    for (const res of [unsubscribe, verify]) {
      expect(res.status).toBe(200);
      expect(res.text).toContain('<form method="post">');
      expect(res.headers["referrer-policy"]).toBe("no-referrer");
    }
    expect(addresses.unsubscribe).not.toHaveBeenCalled();
    expect(addresses.verify).not.toHaveBeenCalled();
  });

  it("unsubscribes on an RFC 8058 one-click POST", async () => {
    addresses.unsubscribe.mockResolvedValueOnce("digest");
    const res = await request(app)
      .post("/api/unsubscribe/token")
      .type("form")
      .send("List-Unsubscribe=One-Click");
    expect(res.status).toBe(200);
    expect(addresses.unsubscribe).toHaveBeenCalledWith("token");
  });

  it("suppresses permanent bounces and complaints from signed webhooks only", async () => {
    const post = (event: object, sign = true) => {
      const body = JSON.stringify(event);
      const timestamp = String(Math.floor(Date.now() / 1000));
      const digest = createHmac("sha256", key).update(`m1.${timestamp}.${body}`).digest("base64");
      return request(app)
        .post("/api/webhooks/email")
        .set({ "svix-id": "m1", "svix-timestamp": timestamp, "svix-signature": sign ? `v1,${digest}` : "v1,AAAA" })
        .type("json")
        .send(body);
    };
    const bounce = (type: string) => ({ type: "email.bounced", data: { to: ["a@example.com"], bounce: { type } } });

    expect((await post(bounce("Permanent"))).status).toBe(503);
    process.env.EMAIL_WEBHOOK_SECRET = `whsec_${key.toString("base64")}`;
    expect((await post(bounce("Permanent"), false)).status).toBe(401);
    expect((await post(bounce("Transient"))).status).toBe(200);
    expect((await post({ type: "email.delivered", data: { to: ["a@example.com"] } })).status).toBe(200);
    expect(addresses.suppress).not.toHaveBeenCalled();

    await post(bounce("Permanent"));
    await post({ type: "email.complained", data: { to: ["b@example.com"] } });
    expect(addresses.suppress.mock.calls).toEqual([
      ["a@example.com", "bounce"],
      ["b@example.com", "complaint"],
    ]);
  });
});

describe("email jobs", () => {
  it("accept every notification kind and reject unknown payloads", () => {
    for (const notification of NOTIFICATIONS) {
      const job = { v: 1, task: "notification", userId: "u", dedupeKey: "k", notification };
      expect(EmailJob.parse(job)).toEqual(job);
    }
    expect(EmailJob.parse({ v: 1, task: "notification", userId: "u" })).toBeNull();
    expect(EmailJob.parse({ v: 2, task: "run-digest" })).toBeNull();
  });
});

describe("arena-starting emails", () => {
  it("are scheduled for 15 minutes before the deadline and never after it", async () => {
    const { EmailNotifier: Notifier } = await import("../../src/services/email/emailNotifier");
    const addBulk = jest.fn();
    const prisma = { notificationPreference: { findMany: jest.fn().mockResolvedValue([{ userId: "u-1" }]) } };
    const notifier: EmailNotifier = new Notifier(prisma as never, { addBulk });
    const now = new Date("2026-12-20T12:00:00.000Z");
    const at = (minutes: number) => new Date(now.getTime() + minutes * 60_000);

    await notifier.arenaStarting("arena-1", at(60), ["GWALLET"], now);
    await notifier.arenaStarting("arena-1", at(5), ["GWALLET"], now);
    await notifier.arenaStarting("arena-1", at(0), ["GWALLET"], now);
    expect(addBulk).toHaveBeenCalledTimes(2);
    expect(addBulk.mock.calls[0][0][0].opts.delay).toBe(45 * 60_000);
    expect(addBulk.mock.calls[1][0][0].opts.delay).toBeUndefined();
    expect(addBulk.mock.calls[0][0][0].data.notAfter).toBe(at(60).toISOString());
    expect(JSON.stringify(addBulk.mock.calls)).not.toContain("GWALLET");
  });
});

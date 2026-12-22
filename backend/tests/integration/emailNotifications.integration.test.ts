import { randomUUID } from "node:crypto";
import { prisma } from "../../src/db/prisma";
import { DataExportService } from "../../src/services/dataExportService";
import { EmailAddressService } from "../../src/services/email/emailAddressService";
import { EmailNotifier } from "../../src/services/email/emailNotifier";
import {
  EmailProviderError,
  type EmailConfig,
  type OutgoingEmail,
} from "../../src/services/email/emailProvider";
import { NotificationPreferencesService } from "../../src/services/notificationPreferencesService";
import { createEmailJobHandler, handleEmailJobFailure } from "../../src/workers/emailWorker";
import { RetentionWorker } from "../../src/workers/retentionWorker";

/** Email channel against a real database, with a fake provider (#1896). */
describe("email notifications (#1896)", () => {
  let outbox: OutgoingEmail[];
  let failWith: EmailProviderError | null;
  let queued: unknown[];
  let now: Date;
  let wait: number | null;
  let userId: string;
  let wallet: string;
  let address: string;

  const config: EmailConfig = {
    provider: {
      name: "fake",
      send: async (email) => {
        if (failWith) throw failWith;
        outbox.push(email);
      },
    },
    linkOrigin: "https://api.example",
    webOrigin: "https://app.example",
    tokenSecret: "integration-token-secret-32-characters",
  };
  const addresses = new EmailAddressService(prisma, config, {
    enqueueVerification: async (id) => {
      queued.push({ v: 1, task: "verification", userId: id });
    },
    limit: async () => wait,
    now: () => now,
  });
  const notifier = new EmailNotifier(prisma, {
    addBulk: async (jobs) => {
      queued.push(...jobs.map((job) => job.data));
      return [];
    },
  });
  const handle = createEmailJobHandler(prisma, { config, addresses }, {
    runDigest: async () => undefined,
    now: () => now,
  });
  const preferences = new NotificationPreferencesService(prisma);

  const drain = async () => {
    for (const job of queued.splice(0)) await handle(job);
  };
  const tokenIn = (email: OutgoingEmail, path: string) =>
    new RegExp(`https://api\\.example/api/${path}/([\\w.-]+)`).exec(email.text)![1]!;
  const ledger = () => prisma.notificationDelivery.findMany({ where: { userId, channel: "email" } });

  async function addVerifiedAddress(): Promise<void> {
    await addresses.requestVerification(userId, { email: address });
    await drain();
    expect(await addresses.verify(tokenIn(outbox.pop()!, "email/verify"))).toBe(true);
  }

  beforeEach(async () => {
    outbox = [];
    queued = [];
    failWith = null;
    wait = null;
    now = new Date();
    wallet = `G${randomUUID()}`;
    address = `${randomUUID()}@example.com`;
    userId = (await prisma.user.create({ data: { walletAddress: wallet } })).id;
  });

  it("mails an address only after its link was used, once", async () => {
    await preferences.updatePreferences(userId, { emailEnabled: true, email: address });
    await notifier.payoutReady("arena-1", wallet);
    expect(queued).toEqual([]);
    // Nor when a job got queued anyway.
    await handle({
      v: 1,
      task: "notification",
      userId,
      dedupeKey: "forced",
      notification: { kind: "payout-ready", arenaId: "arena-1" },
    });
    expect(outbox).toEqual([]);

    await addresses.requestVerification(userId, { email: ` ${address.toUpperCase()} `, locale: "es" });
    await drain();
    const token = tokenIn(outbox[0]!, "email/verify");
    expect(outbox[0]!.to).toBe(address);
    expect(await addresses.verify(token, randomUUID())).toBe(false);
    expect(await addresses.verify(token, userId)).toBe(true);
    expect(await addresses.verify(token, userId)).toBe(false);

    await notifier.payoutReady("arena-1", wallet);
    await drain();
    expect(outbox).toHaveLength(2);
    expect(outbox[1]!.subject).toMatch(/premio/);
  });

  it("expires links, replaces them on resend and limits how often they are sent", async () => {
    await addresses.requestVerification(userId, { email: address });
    await drain();
    const first = tokenIn(outbox[0]!, "email/verify");
    await addresses.requestVerification(userId, { email: address });
    await drain();
    const second = tokenIn(outbox[1]!, "email/verify");
    expect(await addresses.verify(first)).toBe(false);

    now = new Date(now.getTime() + 24 * 3_600_000 + 1);
    expect(await addresses.verify(second)).toBe(false);

    wait = 120;
    expect(await addresses.requestVerification(userId, { email: address })).toEqual({
      status: "pending",
      retryAfterSeconds: 120,
    });
    expect(queued).toEqual([]);
  });

  it("makes a changed address unverified again", async () => {
    await addVerifiedAddress();
    const changed = await preferences.updatePreferences(userId, { email: `new-${address}` });
    expect(changed.emailVerified).toBe(false);
    await notifier.payoutReady("arena-1", wallet);
    expect(queued).toEqual([]);
  });

  it("delivers once per dedupe key", async () => {
    await addVerifiedAddress();
    await notifier.payoutReady("arena-1", userId);
    queued.push(queued[0]);
    await drain();
    expect(outbox).toHaveLength(1);
    expect((await ledger()).map((row) => row.status)).toEqual(["sent"]);
  });

  it("keeps a delivery pending through an outage and sends it on retry", async () => {
    await addVerifiedAddress();
    await notifier.payoutReady("arena-1", userId);
    const job = queued.pop() as never;

    failWith = new EmailProviderError("temporary", "provider down");
    await expect(handle(job)).rejects.toThrow(/retried/);
    expect((await ledger()).map((row) => row.status)).toEqual(["pending"]);

    failWith = null;
    await handle(job);
    expect(outbox).toHaveLength(1);
    expect((await ledger()).map((row) => row.status)).toEqual(["sent"]);
  });

  it("closes the ledger entry once every attempt has failed", async () => {
    await addVerifiedAddress();
    await notifier.payoutReady("arena-1", userId);
    const data = queued.pop() as never;
    failWith = new EmailProviderError("temporary", "provider down");
    await handle(data).catch(() => undefined);

    const failure = new Error("provider down");
    await handleEmailJobFailure(prisma, { id: "1", data, opts: { attempts: 2 }, attemptsMade: 1 }, failure);
    expect((await ledger())[0]!.status).toBe("pending");
    await handleEmailJobFailure(prisma, { id: "1", data, opts: { attempts: 2 }, attemptsMade: 2 }, failure);
    expect((await ledger())[0]!.status).toBe("failed");
  });

  it("does not send an arena reminder after the start", async () => {
    await addVerifiedAddress();
    await notifier.arenaStarting("arena-1", new Date(now.getTime() + 60_000), [wallet], now);
    now = new Date(now.getTime() + 60_000);
    await drain();
    expect(outbox).toEqual([]);
  });

  it("unsubscribes from one category of email and leaves the rest on", async () => {
    await addVerifiedAddress();
    await notifier.payoutReady("arena-1", userId);
    await drain();
    const token = tokenIn(outbox.pop()!, "unsubscribe");
    expect(await addresses.unsubscribe(token)).toBe("payout");
    expect(await addresses.unsubscribe(token)).toBe("payout");

    const prefs = await preferences.getPreferences(userId);
    expect(prefs.emailOptOuts).toEqual(["payout"]);
    expect(prefs.payoutNotifications).toBe(true);
    expect(await preferences.shouldNotify(userId, "payout", "in_app")).toBe(true);

    await notifier.payoutReady("arena-2", userId);
    await notifier.arenaStarting("arena-2", new Date(now.getTime() + 60_000), [userId], now);
    await drain();
    expect(outbox.map((email) => email.subject)).toEqual(["Your arena is about to start"]);
  });

  it("stops mailing an address that bounced, and refuses to add it again", async () => {
    await addVerifiedAddress();
    failWith = new EmailProviderError("recipient", "no such user");
    await notifier.payoutReady("arena-1", userId);
    await drain();
    failWith = null;
    expect(await addresses.isSuppressed(address.toUpperCase())).toBe(true);

    await notifier.payoutReady("arena-2", userId);
    await drain();
    expect(outbox).toEqual([]);
    await expect(addresses.requestVerification(userId, { email: address })).rejects.toMatchObject({
      code: "EMAIL_UNDELIVERABLE",
    });
    expect(JSON.stringify(await prisma.emailSuppression.findMany())).not.toContain(address);
  });

  it("includes the address in the data export and erases it", async () => {
    await addVerifiedAddress();
    await addresses.suppress(address, "bounce");
    const service = new DataExportService(prisma);
    const mongoUserId = "65f000000000000000000000";

    const exported: Record<string, unknown>[] = [];
    for await (const line of service.exportUserData(mongoUserId, wallet)) {
      if (line.type === "record" && line.section === "postgres.NotificationPreference") {
        exported.push(line.data);
      }
    }
    expect(exported).toEqual([expect.objectContaining({ email: address })]);
    expect(exported[0]).not.toHaveProperty("emailVerificationHash");

    const { deleted } = await service.executeErasure(mongoUserId, wallet);
    expect(deleted).toContain("postgres NotificationPreference");
    expect(await prisma.notificationPreference.findUnique({ where: { userId } })).toBeNull();
    // Still not mailed if someone adds it again.
    expect(await addresses.isSuppressed(address)).toBe(true);
  });

  it("clears addresses that stay unverified for 30 days, and only those", async () => {
    await preferences.updatePreferences(userId, { email: address, digestNotifications: false });
    const verified = await prisma.user.create({ data: { walletAddress: `G${randomUUID()}` } });
    await preferences.updatePreferences(verified.id, { email: `ok-${address}` });
    await prisma.notificationPreference.update({
      where: { userId: verified.id },
      data: { emailVerifiedAt: now },
    });

    const result = await new RetentionWorker(prisma).run({
      now: new Date(now.getTime() + 31 * 86_400_000),
    } as never);
    expect(result.genericDeleted.notificationPreference).toBeGreaterThanOrEqual(1);
    const cleared = await preferences.getPreferences(userId);
    expect(cleared.email).toBeUndefined();
    expect(cleared.digestNotifications).toBe(false);
    expect((await preferences.getPreferences(verified.id)).email).toBe(`ok-${address}`);
  });
});

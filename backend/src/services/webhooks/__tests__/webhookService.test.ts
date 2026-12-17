import { createHmac } from "crypto";
import type { PrismaClient } from "@prisma/client";
import { WebhookService, type WebhookPayload } from "../webhookService";
import { fetchPinned, ForbiddenDestinationError } from "../../../utils/netGuard";
import { webhookSsrfBlockedTotal } from "../../../utils/metrics";

jest.mock("../../../utils/netGuard", () => ({
  ...jest.requireActual("../../../utils/netGuard"),
  fetchPinned: jest.fn(),
}));

const PUBLIC = [{ address: "93.184.215.14", family: 4 }];
const METADATA = [{ address: "169.254.169.254", family: 4 }];

describe("WebhookService", () => {
  let service: WebhookService;
  let prisma: PrismaClient;
  const resolve = jest.fn();

  // Mock Prisma
  const mockPrisma = {
    webhookSubscription: {
      create: jest.fn(),
      findMany: jest.fn(),
      findUniqueOrThrow: jest.fn(),
      update: jest.fn(),
    },
    outboxEvent: {
      findUniqueOrThrow: jest.fn(),
    },
    webhookDeliveryLog: {
      upsert: jest.fn(),
      findMany: jest.fn(),
    },
  } as unknown as PrismaClient;

  beforeEach(() => {
    jest.clearAllMocks();
    resolve.mockReset().mockResolvedValue(PUBLIC);
    service = new WebhookService(mockPrisma, { resolve });
    prisma = mockPrisma;
  });

  describe("createSubscription", () => {
    it("should create a subscription with valid URL", async () => {
      const input = {
        url: "https://example.com/webhook",
        secret: "a".repeat(32),
        eventFilters: ["arena.created"],
      };

      (prisma.webhookSubscription.create as jest.Mock).mockResolvedValue({
        id: "sub-123",
      });

      const result = await service.createSubscription(input);

      expect(result.id).toBe("sub-123");
      expect(prisma.webhookSubscription.create).toHaveBeenCalledWith({
        data: {
          url: input.url,
          secret: input.secret,
          eventFilters: input.eventFilters,
        },
        select: { id: true },
      });
    });

    it("should reject subscription with private IP", async () => {
      const input = {
        url: "http://192.168.1.1/webhook",
        secret: "a".repeat(32),
      };

      await expect(service.createSubscription(input)).rejects.toMatchObject({
        status: 400,
        code: "WEBHOOK_URL_FORBIDDEN",
        details: { reason: "private" },
      });
      expect(prisma.webhookSubscription.create).not.toHaveBeenCalled();
    });

    it("should reject a public hostname that resolves to a private address", async () => {
      resolve.mockResolvedValue(METADATA);
      await expect(
        service.createSubscription({ url: "https://hooks.example.com/", secret: "a".repeat(32) }),
      ).rejects.toMatchObject({ code: "WEBHOOK_URL_FORBIDDEN", details: { reason: "metadata" } });
    });

    it("should reject a hostname that does not resolve", async () => {
      resolve.mockRejectedValue(new Error("ENOTFOUND"));
      await expect(
        service.createSubscription({ url: "https://nope.example.com/", secret: "a".repeat(32) }),
      ).rejects.toMatchObject({ status: 400, details: { reason: "dns_resolution_failed" } });
    });

    it("should default eventFilters to [*]", async () => {
      const input = {
        url: "https://example.com/webhook",
        secret: "a".repeat(32),
      };

      (prisma.webhookSubscription.create as jest.Mock).mockResolvedValue({
        id: "sub-123",
      });

      await service.createSubscription(input);

      expect(prisma.webhookSubscription.create).toHaveBeenCalledWith({
        data: {
          url: input.url,
          secret: input.secret,
          eventFilters: ["*"],
        },
        select: { id: true },
      });
    });
  });

  describe("delivery (#1881)", () => {
    const deliver = async () => {
      (prisma.webhookSubscription.findMany as jest.Mock).mockResolvedValue([
        { id: "sub-1", url: "https://hooks.example.com/in", secret: "s", eventFilters: ["*"] },
      ]);
      (prisma.webhookSubscription.update as jest.Mock).mockResolvedValue({ failureCount: 1 });
      await service.dispatchToSubscriptions("evt-1", "arena.created", "arena-1", {});
      // Deliveries are fire-and-forget; the subscription update is the last step.
      while ((prisma.webhookSubscription.update as jest.Mock).mock.calls.length === 0) {
        await new Promise((done) => setImmediate(done));
      }
      return (prisma.webhookDeliveryLog.upsert as jest.Mock).mock.calls[0][0].create;
    };
    const blocked = async (reason: string) =>
      (await webhookSsrfBlockedTotal.get()).values.find((v) => v.labels.reason === reason)?.value ?? 0;

    it("connects to the addresses that were validated", async () => {
      (fetchPinned as jest.Mock).mockResolvedValue(204);
      expect(await deliver()).toMatchObject({ status: "delivered", httpStatus: 204, error: null });
      expect((fetchPinned as jest.Mock).mock.calls[0][0]).toEqual({
        url: "https://hooks.example.com/in",
        addresses: PUBLIC,
      });
    });

    it("blocks a host that was public at registration and is private at delivery", async () => {
      (prisma.webhookSubscription.create as jest.Mock).mockResolvedValue({ id: "sub-1" });
      await service.createSubscription({ url: "https://hooks.example.com/in", secret: "a".repeat(32) });

      resolve.mockResolvedValue(METADATA);
      const before = await blocked("metadata");
      expect(await deliver()).toMatchObject({ status: "failed", httpStatus: null, error: "metadata" });
      expect(fetchPinned).not.toHaveBeenCalled();
      expect(await blocked("metadata")).toBe(before + 1);
    });

    it("records a redirect as a failed delivery", async () => {
      (fetchPinned as jest.Mock).mockRejectedValue(new ForbiddenDestinationError("redirect_refused", 302));
      const before = await blocked("redirect_refused");
      expect(await deliver()).toMatchObject({ status: "failed", httpStatus: 302, error: "redirect_refused" });
      expect(await blocked("redirect_refused")).toBe(before + 1);
    });

    it("does not count a DNS outage as a blocked delivery", async () => {
      resolve.mockRejectedValue(new Error("EAI_AGAIN"));
      const before = (await webhookSsrfBlockedTotal.get()).values;
      expect(await deliver()).toMatchObject({ status: "failed", error: "dns_resolution_failed" });
      expect((await webhookSsrfBlockedTotal.get()).values).toEqual(before);
    });

    it("validates replays too", async () => {
      (prisma.webhookSubscription.findUniqueOrThrow as jest.Mock).mockResolvedValue({
        id: "sub-1",
        url: "https://hooks.example.com/in",
        secret: "s",
        eventFilters: ["*"],
      });
      (prisma.outboxEvent.findUniqueOrThrow as jest.Mock).mockResolvedValue({
        eventType: "arena.created",
        aggregateId: "arena-1",
        payload: {},
      });
      resolve.mockResolvedValue(METADATA);
      expect(await service.replayDelivery("sub-1", "evt-1")).toEqual({ delivered: false, error: "metadata" });
      expect(fetchPinned).not.toHaveBeenCalled();
    });
  });

  describe("matchesFilters", () => {
    it("should match all events if filters empty or [*]", () => {
      expect(service.matchesFilters("arena.created", [])).toBe(true);
      expect(service.matchesFilters("arena.created", ["*"])).toBe(true);
    });

    it("should match specific event type", () => {
      expect(
        service.matchesFilters("arena.created", ["arena.created", "arena.resolved"])
      ).toBe(true);
    });

    it("should not match excluded event type", () => {
      expect(service.matchesFilters("arena.created", ["arena.resolved"])).toBe(
        false
      );
    });
  });

  describe("createSignature & verifySignature", () => {
    it("should create and verify a valid signature", () => {
      const payload: WebhookPayload = {
        id: "evt-123",
        timestamp: new Date().toISOString(),
        eventType: "arena.created",
        aggregateId: "arena-456",
        data: { foo: "bar" },
      };
      const secret = "my-secret-key";

      const signature = service.createSignature(payload, secret);
      const isValid = service.verifySignature(payload, signature, secret);

      expect(isValid).toBe(true);
    });

    it("should reject signature with wrong secret", () => {
      const payload: WebhookPayload = {
        id: "evt-123",
        timestamp: new Date().toISOString(),
        eventType: "arena.created",
        aggregateId: "arena-456",
        data: { foo: "bar" },
      };
      const secret = "my-secret-key";
      const wrongSecret = "different-secret";

      const signature = service.createSignature(payload, secret);
      const isValid = service.verifySignature(payload, signature, wrongSecret);

      expect(isValid).toBe(false);
    });

    it("should reject old signatures", () => {
      const payload: WebhookPayload = {
        id: "evt-123",
        timestamp: new Date().toISOString(),
        eventType: "arena.created",
        aggregateId: "arena-456",
        data: { foo: "bar" },
      };
      const secret = "my-secret-key";

      const oldTs = Math.floor(Date.now() / 1000) - 600; // 10 minutes ago
      const oldSignature = `ts=${oldTs},sig=fakesig`;

      const isValid = service.verifySignature(payload, oldSignature, secret, 300);
      expect(isValid).toBe(false);
    });
  });

  describe("getActiveSubscriptionsFor", () => {
    it("should fetch active subscriptions for event type", async () => {
      const mockSubs = [
        {
          id: "sub-1",
          url: "https://example.com/webhook",
          secret: "secret-1",
          eventFilters: ["arena.created"],
        },
      ];

      (prisma.webhookSubscription.findMany as jest.Mock).mockResolvedValue(
        mockSubs
      );

      const result = await service.getActiveSubscriptionsFor("arena.created");

      expect(result).toEqual(mockSubs);
      expect(prisma.webhookSubscription.findMany).toHaveBeenCalledWith({
        where: { status: "active" },
        select: {
          id: true,
          url: true,
          secret: true,
          eventFilters: true,
        },
      });
    });
  });
});

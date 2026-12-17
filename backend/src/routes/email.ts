/**
 * Email address, unsubscribe and bounce webhook routes (#1896).
 *
 * The links in emails open pages served here, because they have to work
 * without a wallet session. Opening one changes nothing: mail scanners follow
 * links, so the change is made by the page's button, or by the mail client's
 * one-click POST.
 */
import { Router, type Request, type RequestHandler, type Response } from "express";
import { z } from "zod";
import { env } from "../config/env";
import { prisma } from "../db/prisma";
import { asyncHandler } from "../middleware/validate";
import type { EmailAddressService } from "../services/email/emailAddressService";
import { getEmailRuntime } from "../services/email/emailRuntime";
import { CATEGORY_LABELS, escapeHtml } from "../services/email/emailTemplates";
import { verifyWebhook } from "../services/email/emailTokens";
import { EMAIL_LOCALES } from "../services/notificationPreferencesService";
import { ensurePostgresUserId } from "../services/postgresUser";
import { apiError } from "../utils/apiError";
import { logger } from "../utils/logger";
import { STRING_LIMITS } from "../validation/payloadLimits";

const AddEmailSchema = z.object({
  email: z.string().trim().max(STRING_LIMITS.email).email(),
  locale: z.enum(EMAIL_LOCALES).optional(),
});

const VerifySchema = z.object({ token: z.string().min(1).max(128) });

/** The parts of a Resend event this needs; other events pass through. */
const WebhookEventSchema = z.object({
  type: z.string(),
  data: z
    .object({
      to: z.union([z.string(), z.array(z.string())]).optional(),
      bounce: z.object({ type: z.string().optional() }).optional(),
    })
    .optional(),
});

function page(res: Response, status: number, title: string, body: string, button?: string): void {
  res
    .status(status)
    .set({
      // The URL holds a token.
      "Referrer-Policy": "no-referrer",
      "Content-Security-Policy":
        "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
      "Cache-Control": "no-store",
    })
    .type("html")
    .send(`<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${escapeHtml(title)}</title></head>
<body style="font-family:sans-serif;max-width:480px;margin:10vh auto;padding:0 16px">
<h1>${escapeHtml(title)}</h1>
<p>${escapeHtml(body)}</p>
${button ? `<form method="post"><button type="submit">${escapeHtml(button)}</button></form>` : ""}
</body>
</html>`);
}

export interface EmailRouterDeps {
  addresses: () => EmailAddressService | null;
  resolveUserId: (walletAddress: string) => Promise<string>;
}

const defaultDeps: EmailRouterDeps = {
  addresses: () => getEmailRuntime(prisma)?.addresses ?? null,
  resolveUserId: (walletAddress) => ensurePostgresUserId(prisma, walletAddress),
};

export function createEmailRouter(
  authMiddleware: RequestHandler,
  deps: EmailRouterDeps = defaultDeps,
): Router {
  const router = Router();

  const addresses = (): EmailAddressService => {
    const service = deps.addresses();
    if (!service) {
      throw apiError(503, "EMAIL_NOT_CONFIGURED", "Email notifications are not available");
    }
    return service;
  };
  const currentUserId = (req: Request): Promise<string> => {
    if (!req.user) throw apiError(401, "UNAUTHORIZED", "Unauthorized");
    return deps.resolveUserId(req.user.walletAddress);
  };

  /** POST /api/users/me/email: set the address, or send its link again. */
  router.post(
    "/users/me/email",
    authMiddleware,
    asyncHandler(async (req, res) => {
      const service = addresses();
      const body = AddEmailSchema.parse(req.body);
      const result = await service.requestVerification(await currentUserId(req), body);
      if (result.retryAfterSeconds !== undefined) {
        res.set("Retry-After", String(result.retryAfterSeconds));
        throw apiError(429, "RATE_LIMITED", "Too many verification emails. Please retry later.");
      }
      res.status(result.status === "verified" ? 200 : 202).json({ status: result.status });
    }),
  );

  /** POST /api/users/me/email/verify: confirm from the app, with the link's token. */
  router.post(
    "/users/me/email/verify",
    authMiddleware,
    asyncHandler(async (req, res) => {
      const service = addresses();
      const { token } = VerifySchema.parse(req.body);
      if (!(await service.verify(token, await currentUserId(req)))) {
        throw apiError(400, "INVALID_EMAIL_TOKEN", "The verification link is invalid or has expired");
      }
      res.json({ status: "verified" });
    }),
  );

  router.get("/email/verify/:token", (_req, res) => {
    page(
      res,
      200,
      "Confirm your email",
      "Receive Inverse Arena notifications at this address?",
      "Confirm email",
    );
  });

  router.post(
    "/email/verify/:token",
    asyncHandler(async (req, res) => {
      if (await addresses().verify(String(req.params.token))) {
        page(res, 200, "Email confirmed", "You can close this page.");
      } else {
        page(res, 400, "Link not valid", "It was already used or has expired. Request a new one in the app.");
      }
    }),
  );

  router.get(
    "/unsubscribe/:token",
    asyncHandler(async (req, res) => {
      const category = addresses().unsubscribeCategory(String(req.params.token));
      if (!category) return page(res, 400, "Link not valid", "Open the link from the email again.");
      page(res, 200, "Unsubscribe", `Stop receiving ${CATEGORY_LABELS.en[category]}?`, "Unsubscribe");
    }),
  );

  /** Both the page's button and RFC 8058 one-click requests from mail clients. */
  router.post(
    "/unsubscribe/:token",
    asyncHandler(async (req, res) => {
      const category = await addresses().unsubscribe(String(req.params.token));
      if (!category) return page(res, 400, "Link not valid", "Open the link from the email again.");
      page(
        res,
        200,
        "Unsubscribed",
        `You will no longer receive ${CATEGORY_LABELS.en[category]}. You can turn them back on in the app.`,
      );
    }),
  );

  /**
   * POST /api/webhooks/email: bounces and complaints from the provider. With
   * SMTP, the relay can post the same events, signed the same way.
   */
  router.post(
    "/webhooks/email",
    asyncHandler(async (req, res) => {
      const secret = env.EMAIL_WEBHOOK_SECRET;
      if (!secret) throw apiError(503, "EMAIL_NOT_CONFIGURED", "EMAIL_WEBHOOK_SECRET is not configured");
      const genuine =
        req.rawBody !== undefined &&
        verifyWebhook(
          secret,
          {
            id: req.get("svix-id") ?? req.get("webhook-id"),
            timestamp: req.get("svix-timestamp") ?? req.get("webhook-timestamp"),
            signature: req.get("svix-signature") ?? req.get("webhook-signature"),
          },
          req.rawBody,
        );
      if (!genuine) throw apiError(401, "INVALID_SIGNATURE", "Invalid webhook signature");

      const { type, data } = WebhookEventSchema.parse(req.body);
      const reason =
        type === "email.complained"
          ? "complaint"
          : // A full mailbox or a busy server is not a reason to give up on an address.
            type === "email.bounced" && data?.bounce?.type?.toLowerCase() === "permanent"
            ? "bounce"
            : null;
      if (reason) {
        const recipients = [data?.to ?? []].flat();
        for (const address of recipients) await addresses().suppress(address, reason);
        logger.info({ reason, count: recipients.length }, "Email addresses marked undeliverable");
      }
      res.json({ received: true });
    }),
  );

  return router;
}

/**
 * Playwright visual & layout overflow check under the `en-XA` pseudo-locale (#1964).
 *
 * Run against a local dev/test server (with `NEXT_PUBLIC_ENABLE_PSEUDO_LOCALE=1`
 * or `NODE_ENV !== "production"`):
 *   npx playwright test e2e/pseudo-locale.spec.ts
 */
import { test, expect } from "@playwright/test";

const KEY_ROUTES = ["/", "/arena", "/dashboard"];

test.describe("en-XA pseudo-locale visual & overflow audit (#1964)", () => {
  test.beforeEach(async ({ context, baseURL }) => {
    const url = new URL(baseURL ?? "http://localhost:3000");
    await context.addCookies([
      {
        name: "NEXT_LOCALE",
        value: "en-XA",
        domain: url.hostname,
        path: "/",
      },
    ]);
  });

  for (const route of KEY_ROUTES) {
    test(`renders ${route} in en-XA without horizontal overflow`, async ({ page }) => {
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.goto(route, { waitUntil: "networkidle" });

      // Confirm pseudo-localized bracketed copy rendered on the page.
      const bodyText = await page.locator("body").innerText();
      expect(bodyText).toMatch(/\[.+~.+\]/);

      // Guard against horizontal overflow caused by 40% longer pseudo-localized strings.
      const overflowPx = await page.evaluate(() => {
        return document.documentElement.scrollWidth - document.documentElement.clientWidth;
      });
      expect(overflowPx).toBeLessThanOrEqual(4);

      const safeName = route === "/" ? "home" : route.replace(/^\//, "").replace(/\//g, "-");
      await page.screenshot({
        path: `test-results/pseudo-locale-${safeName}.png`,
        fullPage: false,
      });
    });
  }
});

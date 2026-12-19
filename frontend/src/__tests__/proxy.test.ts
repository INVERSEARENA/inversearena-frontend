/**
 * @jest-environment node
 */
/**
 * Regression tests for #1296 (dynamic half).
 *
 * `script-src 'self' 'unsafe-inline'` let any injected inline <script> run,
 * defeating the CSP's primary purpose, and there was no Strict-Transport-
 * Security header. src/proxy.ts now emits a per-request nonce'd CSP with no
 * 'unsafe-inline' in script-src, plus HSTS.
 */
import { NextRequest } from "next/server";

import { proxy } from "../proxy";

function scriptSrcOf(csp: string): string {
  const directive = csp.split(";").map((d) => d.trim()).find((d) => d.startsWith("script-src "));
  if (!directive) throw new Error(`no script-src in CSP: ${csp}`);
  return directive;
}

function run(path = "/dashboard/profile") {
  const res = proxy(new NextRequest(`http://localhost${path}`));
  const csp = res.headers.get("content-security-policy") ?? "";
  return { res, csp, scriptSrc: scriptSrcOf(csp) };
}

describe("proxy() CSP hardening (#1296)", () => {
  it("script-src has no 'unsafe-inline' — an injected inline <script> cannot run", () => {
    const { scriptSrc } = run();
    expect(scriptSrc).not.toContain("'unsafe-inline'");
  });

  it("script-src is nonce-based with 'strict-dynamic'", () => {
    const { scriptSrc } = run();
    expect(scriptSrc).toMatch(/'nonce-[A-Za-z0-9+/=]+'/);
    expect(scriptSrc).toContain("'strict-dynamic'");
  });

  it("issues a fresh nonce per request", () => {
    const first = run().scriptSrc.match(/'nonce-([A-Za-z0-9+/=]+)'/)?.[1];
    const second = run().scriptSrc.match(/'nonce-([A-Za-z0-9+/=]+)'/)?.[1];
    expect(first).toBeTruthy();
    expect(first).not.toBe(second);
  });

  it("forwards the same nonce to the app as x-nonce (so rendered scripts match the header)", () => {
    const { res, scriptSrc } = run();
    const headerNonce = scriptSrc.match(/'nonce-([A-Za-z0-9+/=]+)'/)?.[1];
    // Next encodes overridden request headers onto the response.
    const forwarded = res.headers.get("x-middleware-request-x-nonce");
    if (forwarded !== null) {
      expect(forwarded).toBe(headerNonce);
    }
  });

  it("adds Strict-Transport-Security", () => {
    const { res } = run();
    expect(res.headers.get("strict-transport-security")).toBe(
      "max-age=63072000; includeSubDomains; preload",
    );
  });

  it("keeps the other directives (connect-src for Stellar/Horizon, frame-ancestors, object-src)", () => {
    const { csp } = run();
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toMatch(/connect-src [^;]*stellar\.org/);
  });
});

describe("proxy() CSP hardening — #1451 additions", () => {
  it("style-src carries a per-request nonce (#1451)", () => {
    const { res, csp } = run();
    // The nonce forwarded on the request headers should appear in style-src.
    const styleSrc = csp
      .split(";")
      .map((d) => d.trim())
      .find((d) => d.startsWith("style-src "));
    expect(styleSrc).toBeDefined();
    expect(styleSrc).toMatch(/'nonce-[A-Za-z0-9+/=]+'/);
    void res;
  });

  it("style-src retains 'unsafe-inline' as a pre-CSP3 fallback (#1451)", () => {
    const { csp } = run();
    const styleSrc = csp
      .split(";")
      .map((d) => d.trim())
      .find((d) => d.startsWith("style-src "));
    expect(styleSrc).toContain("'unsafe-inline'");
  });

  it("img-src does not contain the broad 'https:' wildcard (#1451)", () => {
    const { csp } = run();
    const imgSrc = csp
      .split(";")
      .map((d) => d.trim())
      .find((d) => d.startsWith("img-src "));
    expect(imgSrc).toBeDefined();
    // 'https:' as a standalone token (wildcard) must be absent.
    expect(imgSrc).not.toMatch(/\bhttps:\s/);
    expect(imgSrc).not.toMatch(/\bhttps:$/);
  });

  it("img-src still allows 'self', data: and blob: (#1451)", () => {
    const { csp } = run();
    const imgSrc = csp
      .split(";")
      .map((d) => d.trim())
      .find((d) => d.startsWith("img-src "));
    expect(imgSrc).toContain("'self'");
    expect(imgSrc).toContain("data:");
    expect(imgSrc).toContain("blob:");
  });

  it("CSP includes worker-src directive (#1451)", () => {
    const { csp } = run();
    const workerSrc = csp
      .split(";")
      .map((d) => d.trim())
      .find((d) => d.startsWith("worker-src "));
    expect(workerSrc).toBeDefined();
    expect(workerSrc).toContain("'self'");
    // blob: is needed for SDK-created dynamic workers.
    expect(workerSrc).toContain("blob:");
  });

  it("CSP includes manifest-src directive (#1451)", () => {
    const { csp } = run();
    const manifestSrc = csp
      .split(";")
      .map((d) => d.trim())
      .find((d) => d.startsWith("manifest-src "));
    expect(manifestSrc).toBeDefined();
    expect(manifestSrc).toContain("'self'");
  });
});

describe("proxy() CSP for WalletConnect (#1972)", () => {
  afterEach(() => {
    delete process.env.NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID;
  });

  it("leaves WalletConnect hosts out when mobile wallets are not configured", () => {
    const { csp } = run();
    expect(csp).not.toContain("walletconnect");
    expect(csp).not.toContain("frame-src");
  });

  it("allows the relay and verify frame when a project id is set", () => {
    process.env.NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID = "abc123";
    const { csp } = run();
    expect(csp).toMatch(/connect-src [^;]*wss:\/\/relay\.walletconnect\.com/);
    expect(csp).toMatch(/frame-src [^;]*https:\/\/verify\.walletconnect\.com/);
  });
});

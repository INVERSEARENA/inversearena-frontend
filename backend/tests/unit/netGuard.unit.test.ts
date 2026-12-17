/** Outbound destination guard (#1881). */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  assertPublicDestination,
  DestinationUnresolvedError,
  fetchPinned,
  forbiddenAddressReason,
  ForbiddenDestinationError,
  pinnedLookup,
} from "../../src/utils/netGuard";

const v4 = (address: string) => ({ address, family: 4 });
const v6 = (address: string) => ({ address, family: 6 });
const resolvesTo = (...addresses: Array<{ address: string; family: number }>) => ({
  resolve: jest.fn().mockResolvedValue(addresses),
});
const PUBLIC = v4("93.184.215.14");

const reasonFor = async (url: string, options = resolvesTo(PUBLIC)) => {
  try {
    await assertPublicDestination(url, options);
    return null;
  } catch (err) {
    if (err instanceof ForbiddenDestinationError) return err.reason;
    throw err;
  }
};

describe("netGuard", () => {
  const originalEnv = process.env;
  beforeEach(() => {
    process.env = { ...originalEnv, NODE_ENV: "test" };
    delete process.env.WEBHOOK_ALLOWED_PORTS;
  });
  afterAll(() => {
    process.env = originalEnv;
  });

  it.each([
    ["169.254.169.254", "metadata"],
    ["fd00:ec2::254", "metadata"],
    ["168.63.129.16", "metadata"],
    ["100.100.100.200", "metadata"],
    ["127.0.0.1", "loopback"],
    ["::1", "loopback"],
    ["::ffff:127.0.0.1", "loopback"],
    ["::ffff:a9fe:a9fe", "metadata"],
    ["0.0.0.0", "unspecified"],
    ["::", "unspecified"],
    ["10.1.2.3", "private"],
    ["172.31.255.255", "private"],
    ["192.168.0.1", "private"],
    ["100.64.0.1", "cgnat"],
    ["169.254.0.1", "link_local"],
    ["fe80::1", "link_local"],
    ["fe80::1%eth0", "link_local"],
    ["fd00::1", "unique_local"],
    ["fc00::1", "unique_local"],
    ["224.0.0.1", "multicast"],
    ["ff02::1", "multicast"],
    ["255.255.255.255", "reserved"],
    ["240.0.0.1", "reserved"],
    ["198.18.0.1", "reserved"],
    ["::127.0.0.1", "reserved"], // IPv4-compatible
    ["64:ff9b::7f00:1", "reserved"], // NAT64
    ["2002:7f00:1::", "reserved"], // 6to4
    ["2001::1", "reserved"], // Teredo
    ["fec0::1", "reserved"], // site-local
    ["not-an-ip", "reserved"],
    ["93.184.215.14", null],
    ["172.32.0.1", null],
    ["100.128.0.1", null],
    ["2606:4700::1111", null],
    ["2001:4860:4860::8888", null],
    ["::ffff:8.8.8.8", null],
  ])("classifies %s as %s", (address, reason) => {
    expect(forbiddenAddressReason(address)).toBe(reason);
  });

  it.each([
    ["https://169.254.169.254/latest/meta-data", "metadata"],
    ["https://[::ffff:127.0.0.1]/", "loopback"],
    ["https://2130706433/", "loopback"],
    ["https://0x7f.1/", "loopback"],
    ["https://0177.0.0.1/", "loopback"],
    ["https://127.0.0.1./", "loopback"],
    ["https://[fd00::1]/", "unique_local"],
    ["https://0/", "unspecified"],
    ["https://user:pass@example.com/", "credentials_not_allowed"],
    ["https://example.com:22/", "port_not_allowed"],
    ["ftp://example.com/", "scheme_not_allowed"],
    ["file:///etc/passwd", "scheme_not_allowed"],
    ["not a url", "invalid_url"],
    ["https://example.com/", null],
    ["https://example.com:8443/", null],
    ["http://example.com/", null],
  ])("judges %s as %s without DNS for literals", async (url, reason) => {
    expect(await reasonFor(url)).toBe(reason);
  });

  it("refuses http in production", async () => {
    process.env.NODE_ENV = "production";
    expect(await reasonFor("http://example.com/")).toBe("scheme_not_allowed");
    expect(await reasonFor("https://example.com/")).toBeNull();
  });

  it("reads the allowed ports from WEBHOOK_ALLOWED_PORTS", async () => {
    process.env.WEBHOOK_ALLOWED_PORTS = "9443, 443";
    expect(await reasonFor("https://example.com:9443/")).toBeNull();
    expect(await reasonFor("https://example.com:8443/")).toBe("port_not_allowed");
  });

  it("refuses a host with mixed public and private addresses", async () => {
    expect(await reasonFor("https://example.com/", resolvesTo(PUBLIC, v4("10.0.0.1")))).toBe("private");
    expect(await reasonFor("https://example.com/", resolvesTo(PUBLIC, v6("::1")))).toBe("loopback");
  });

  it("resolves IDN hosts by their punycode name", async () => {
    const options = resolvesTo(PUBLIC);
    const destination = await assertPublicDestination("https://bücher.example/hook", options);
    expect(options.resolve).toHaveBeenCalledWith("xn--bcher-kva.example");
    expect(destination).toEqual({ url: "https://xn--bcher-kva.example/hook", addresses: [PUBLIC] });
  });

  it("reports an unresolvable host separately from a refused one", async () => {
    await expect(assertPublicDestination("https://example.com/", resolvesTo())).rejects.toThrow(
      DestinationUnresolvedError,
    );
    const failing = { resolve: jest.fn().mockRejectedValue(new Error("ENOTFOUND")) };
    await expect(assertPublicDestination("https://example.com/", failing)).rejects.toThrow(
      DestinationUnresolvedError,
    );
  });

  it("pins lookups to the validated addresses in every form net.connect asks for", () => {
    const lookup = pinnedLookup([PUBLIC, v6("2606:4700::1111")]);
    const callback = jest.fn();
    lookup("evil.example", { all: true }, callback);
    expect(callback).toHaveBeenLastCalledWith(null, [PUBLIC, v6("2606:4700::1111")]);
    lookup("evil.example", { family: 6 }, callback);
    expect(callback).toHaveBeenLastCalledWith(null, "2606:4700::1111", 6);
    pinnedLookup([PUBLIC])("evil.example", { family: 6 }, callback);
    expect(callback.mock.lastCall[0]).toMatchObject({ code: "ENOTFOUND" });
  });

  describe("fetchPinned", () => {
    const servers: Server[] = [];
    const serve = async (handler: Parameters<typeof createServer>[1]) => {
      const server = createServer(handler as never);
      servers.push(server);
      await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
      return (server.address() as AddressInfo).port;
    };
    const request = () => ({ method: "POST", headers: {}, body: "{}", signal: AbortSignal.timeout(5_000) });
    afterEach(async () => {
      await Promise.all(servers.splice(0).map((s) => new Promise((done) => s.close(done))));
    });

    it("connects to the pinned address and keeps the original Host", async () => {
      let host: string | undefined;
      const port = await serve((req, res) => {
        host = req.headers.host;
        res.writeHead(202).end("ok");
      });
      // `.invalid` never resolves, so reaching the server proves DNS was not used.
      const status = await fetchPinned(
        { url: `http://hooks.invalid:${port}/`, addresses: [v4("127.0.0.1")] },
        request(),
      );
      expect(status).toBe(202);
      expect(host).toBe(`hooks.invalid:${port}`);
    });

    it("refuses a redirect to localhost without following it", async () => {
      const internal = jest.fn((_req, res) => res.end());
      const internalPort = await serve(internal);
      const port = await serve((_req, res) => {
        res.writeHead(302, { location: `http://127.0.0.1:${internalPort}/admin` }).end();
      });
      await expect(
        fetchPinned({ url: `http://hooks.invalid:${port}/`, addresses: [v4("127.0.0.1")] }, request()),
      ).rejects.toMatchObject({ reason: "redirect_refused", httpStatus: 302 });
      expect(internal).not.toHaveBeenCalled();
    });
  });
});

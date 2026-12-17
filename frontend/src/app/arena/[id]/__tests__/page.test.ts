import { getLocale } from "next-intl/server";
import { generateMetadata } from "../page";

jest.mock("next-intl/server", () => ({
  getLocale: jest.fn(),
}));

describe("arena share metadata", () => {
  const mockedGetLocale = jest.mocked(getLocale);

  beforeEach(() => {
    jest.clearAllMocks();
    mockedGetLocale.mockResolvedValue("en");
    global.fetch = jest.fn();
  });

  it("uses public arena stats for settled metadata and canonical social URLs", async () => {
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        arenaName: "Final Showdown",
        currentPot: 125,
        playerCount: 8,
        currentRound: 4,
        stakeToken: "USDC",
        status: "settled",
      }),
    });

    const metadata = await generateMetadata({
      params: Promise.resolve({ id: "arena-123" }),
    });

    expect(metadata.title).toBe("Final Showdown | Inverse Arena");
    expect(metadata.description).toContain("Settled arena with a 125 USDC pool");
    expect(metadata.alternates?.canonical).toBe(
      "https://app.inversearena.io/arena/arena-123",
    );
    expect(metadata.openGraph?.images).toEqual([
      expect.objectContaining({
        url: "https://app.inversearena.io/arena/arena-123/opengraph-image",
      }),
    ]);
  });

  it("localizes metadata and falls back to a neutral description when stats are unavailable", async () => {
    mockedGetLocale.mockResolvedValue("es");
    (global.fetch as jest.Mock).mockResolvedValueOnce({ ok: false });

    const metadata = await generateMetadata({
      params: Promise.resolve({ id: "arena-123" }),
    });

    expect(metadata.title).toBe("Arena arena-123 | Inverse Arena");
    expect(metadata.description).toBe("Mira esta arena de Inverse Arena.");
  });
});

jest.mock("../../src/services/ledgerClock", () => ({
  getCurrentLedgerSequence: jest.fn(async () => 100),
}));

import { getCurrentLedgerSequence } from "../../src/services/ledgerClock";
import {
  DashboardBootstrapService,
  resetSectionCacheForTest,
  TOTAL_BUDGET_MS,
} from "../../src/services/dashboardBootstrapService";

const ledger = getCurrentLedgerSequence as jest.Mock;
const later = <T>(value: T, ms: number) => new Promise<T>((r) => setTimeout(() => r(value), ms));

function build(portfolioDelayMs = 0) {
  const loaders = {
    profile: jest.fn(async () => ({}) as never),
    watchlist: jest.fn(async () => ({ watchedArenaIds: [] as string[] })),
    portfolio: jest.fn(() => later({ totalExposure: 1 } as never, portfolioDelayMs)),
    notifications: jest.fn(async () => ({}) as never),
    platform: jest.fn(async () => ({ active: false }) as never),
  };
  return { loaders, service: new DashboardBootstrapService({} as never, loaders) };
}

describe("dashboard bootstrap composition (#1957)", () => {
  beforeEach(() => {
    resetSectionCacheForTest();
    ledger.mockResolvedValue(100);
  });

  it("marks a late section pending within the budget, then serves the same load", async () => {
    const { loaders, service } = build(TOTAL_BUDGET_MS + 300);

    const started = Date.now();
    const response = await service.compose("user-1");

    expect(Date.now() - started).toBeLessThan(TOTAL_BUDGET_MS + 150);
    expect(response.sections.portfolio).toMatchObject({ pending: true, data: null });
    expect(response.sections.profile).toMatchObject({ pending: false, state: "ok" });
    expect(response.outcome).toBe("partial");

    const section = await service.getSection("user-1", "portfolio");
    expect(section).toMatchObject({ state: "ok", pending: false });
    expect(loaders.portfolio).toHaveBeenCalledTimes(1);
  });

  it("reuses results within a ledger and reloads on the next one", async () => {
    const { loaders, service } = build();

    await service.compose("user-1");
    await service.compose("user-1");
    expect(loaders.profile).toHaveBeenCalledTimes(1);

    ledger.mockResolvedValue(101);
    await service.compose("user-1");
    expect(loaders.profile).toHaveBeenCalledTimes(2);
  });

  it("shares only public sections across users", async () => {
    const { loaders, service } = build();

    await service.compose("user-1");
    await service.compose("user-2");

    expect(loaders.profile).toHaveBeenCalledTimes(2);
    expect(loaders.platform).toHaveBeenCalledTimes(1);
  });

  it("serves stale data when a refresh fails, and isolates the failure", async () => {
    const { loaders, service } = build();
    await service.compose("user-1");
    ledger.mockResolvedValue(101);
    loaders.watchlist.mockRejectedValueOnce(new Error("db down"));

    const { sections } = await service.compose("user-1");

    expect(sections.watchlist).toMatchObject({ state: "stale", pending: false });
    expect(sections.profile.state).toBe("ok");
  });

  it("does not wait on a slow ledger RPC", async () => {
    ledger.mockImplementation(() => later(100, 2_000));
    const { service } = build();

    const started = Date.now();
    const response = await service.compose("user-1");

    expect(Date.now() - started).toBeLessThan(TOTAL_BUDGET_MS);
    expect(response.ledgerSequence).toBeNull();
    expect(response.outcome).toBe("ok");
  });
});

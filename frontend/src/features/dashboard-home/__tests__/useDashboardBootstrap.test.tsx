import { renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { apiClient } from "@/shared/lib/api/client";
import { useDashboardBootstrap } from "../hooks/useDashboardBootstrap";

jest.mock("@/shared/lib/api/client", () => ({ apiClient: { get: jest.fn() } }));
jest.mock("@/shared/lib/session/sessionStore", () => ({
  subscribeSession: () => () => {},
  getSessionTokens: () => ({ accessToken: "a", refreshToken: "r" }),
  getSessionState: () => ({ walletAddress: "GWALLET" }),
}));

const ok = (data: unknown) => ({ state: "ok", data, pending: false });

it("fetches only pending sections from their own endpoint and merges them", async () => {
  const get = apiClient.get as jest.Mock;
  get.mockImplementation(async (url: string) =>
    url.endsWith("/sections/portfolio")
      ? ok({ totalExposure: 7, totalPendingClaims: 2 })
      : {
          sections: {
            profile: ok({ gamesPlayed: 3, gamesWon: 1 }),
            watchlist: ok({ watchedArenaIds: [] }),
            portfolio: { state: "unavailable", data: null, pending: true },
            notifications: ok({ inAppEnabled: true }),
            platform: ok({ active: false }),
          },
        },
  );
  const client = new QueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );

  const { result } = renderHook(() => useDashboardBootstrap(), { wrapper });

  await waitFor(() => expect(result.current.sections?.portfolio.data?.totalExposure).toBe(7));
  expect(get.mock.calls.map(([url]) => url)).toEqual([
    "/api/dashboard/bootstrap",
    "/api/dashboard/bootstrap/sections/portfolio",
  ]);
});

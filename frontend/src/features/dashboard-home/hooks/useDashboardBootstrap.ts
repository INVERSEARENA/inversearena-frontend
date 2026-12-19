"use client";

/**
 * Dashboard bootstrap (#1501, #1957): one request for every section, then a
 * lazy fetch for each section the server marked `pending`.
 */
import { useSyncExternalStore } from "react";
import { useQueries, useQuery } from "@tanstack/react-query";
import { apiClient } from "@/shared/lib/api/client";
import { queryKeys } from "@/shared/lib/query/queryClient";
import {
  getSessionState,
  getSessionTokens,
  subscribeSession,
} from "@/shared/lib/session/sessionStore";
import {
  bootstrapSchema,
  sectionSchemas,
  type BootstrapSections,
  type SectionName,
} from "../model/bootstrap";

const ENDPOINT = "/api/dashboard/bootstrap";

export interface DashboardBootstrap {
  isAuthenticated: boolean;
  isError: boolean;
  /** Undefined until the bootstrap response arrives. */
  sections: BootstrapSections | undefined;
}

export function useDashboardBootstrap(): DashboardBootstrap {
  const isAuthenticated = useSyncExternalStore(
    subscribeSession,
    () => getSessionTokens() !== null,
    () => false,
  );
  const wallet = useSyncExternalStore(
    subscribeSession,
    () => getSessionState().walletAddress,
    () => null,
  );

  const bootstrap = useQuery({
    queryKey: queryKeys.dashboard.bootstrap(wallet),
    queryFn: async ({ signal }) =>
      bootstrapSchema.parse(await apiClient.get<unknown>(ENDPOINT, { signal })),
    enabled: isAuthenticated,
  });

  const names = Object.keys(sectionSchemas) as SectionName[];
  const pending = names.filter((name) => bootstrap.data?.sections[name].pending);
  const lazy = useQueries({
    queries: pending.map((name) => ({
      queryKey: queryKeys.dashboard.section(wallet, name),
      queryFn: async ({ signal }: { signal: AbortSignal }) =>
        sectionSchemas[name].parse(
          await apiClient.get<unknown>(`${ENDPOINT}/sections/${name}`, { signal }),
        ),
    })),
  });

  let sections = bootstrap.data?.sections;
  if (sections) {
    const resolved = pending.flatMap((name, i) => {
      if (lazy[i]?.data) return [[name, lazy[i].data]];
      // A failed lazy fetch is no longer pending, so it renders as unavailable.
      return lazy[i]?.isError ? [[name, { ...bootstrap.data!.sections[name], pending: false }]] : [];
    });
    sections = { ...sections, ...Object.fromEntries(resolved) };
  }

  return { isAuthenticated, isError: bootstrap.isError, sections };
}

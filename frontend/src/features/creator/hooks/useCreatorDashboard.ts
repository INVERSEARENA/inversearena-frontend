"use client";

import { useCallback, useState } from "react";
import { apiClient } from "@/shared/lib/api/client";

export function useCreatorDashboard() {
  const [refreshing, setRefreshing] = useState(false);

  const refresh = useCallback(async (walletAddress?: string) => {
    if (!walletAddress) return;
    setRefreshing(true);
    try {
      await Promise.all([
        apiClient.get("/api/creator/series"),
        fetch("/api/creator/arenas?limit=50"),
      ]);
    } finally {
      setRefreshing(false);
    }
  }, []);

  return { refreshing, refresh };
}

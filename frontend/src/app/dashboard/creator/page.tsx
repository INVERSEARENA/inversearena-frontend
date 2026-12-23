"use client";

import dynamic from "next/dynamic";

const CreatorOperationsConsole = dynamic(
  () =>
    import("@/features/creator/components/CreatorOperationsConsole").then(
      (module) => module.default,
    ),
  { ssr: false },
);

export default function CreatorDashboardPage() {
  return <CreatorOperationsConsole />;
}

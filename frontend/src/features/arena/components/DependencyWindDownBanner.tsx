"use client";

import { useRegistryLifecycle } from "@/features/pools/model/useRegistryLifecycle";

type Props = {
  token?: string | undefined;
  vault?: string | undefined;
  oracle?: string | undefined;
};

const KIND_LABEL = { token: "stake token", vault: "yield vault", oracle: "oracle" } as const;

/**
 * Explains why a live arena is closing when the protocol operators disabled
 * one of its integrations (#1973). Renders nothing while every dependency is
 * `Active` or `Deprecated`: deprecation never stops an existing arena, and an
 * unreadable registry reads as `Active`, so a read outage cannot raise it.
 */
export function DependencyWindDownBanner({ token, vault, oracle }: Props) {
  const snapshot = useRegistryLifecycle({ enabled: true, token, vault, oracle });
  const disabled = snapshot.entries.filter((entry) => entry.state === "Disabled");
  if (disabled.length === 0) return null;

  const what = disabled.map((entry) => KIND_LABEL[entry.kind]).join(" and ");
  return (
    <div role="alert" className="neubrutalist-border bg-amber-300 p-4 font-display text-black">
      <p className="font-black uppercase">This arena is being wound down</p>
      <p className="text-sm font-semibold">
        The protocol operators disabled this arena&apos;s {what}. Joining and new rounds are blocked.
        The arena is cancelled and every player, eliminated or not, can claim their full entry fee
        back from the claim inbox.
      </p>
    </div>
  );
}

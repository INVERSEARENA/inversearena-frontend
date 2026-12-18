/**
 * On-chain arena verification for the claim inbox (#1489).
 *
 * Split out of `claimInboxService` so the service has no dependency on
 * the chain readers: it takes its verifier by injection, and this module is the
 * production implementation.
 *
 * @module
 */

import { getChainReaders } from "./chain";
import { hasReadValue } from "../types/onChainRead";
import type { ClaimInboxArenaState } from "../types/claimInbox";
import type { ClaimInboxVerifier } from "./claimInboxService";

/**
 * Verify a batch of arenas, one RPC read each, in parallel.
 *
 * Parallel because the reads are independent and the whole set is bounded by
 * the caller's wall-clock budget: run serially, latency would be the arena
 * count multiplied by a single read, and any wallet with a few positions
 * would exhaust the budget and see everything report `unavailable`.
 *
 * A per-arena failure is dropped rather than thrown, because one bad contract
 * id must not make the whole inbox unreadable — the other positions are still
 * actionable and still worth showing. The dropped arena is not silently
 * treated as verified: the caller distinguishes "absent from the map" from
 * "read successfully" and reports the former as `unavailable`.
 *
 * The read now returns a typed availability result (#1519), so a transient
 * RPC outage surfaces as `unavailable` and is dropped — it is no longer
 * silently rewritten to the benign `"Open"` state.
 */
export const verifyArenasOnChain: ClaimInboxVerifier = async (arenaIds) => {
  const entries = await Promise.all(
    arenaIds.map(async (arenaId) => {
      try {
        const result = await getChainReaders().arena.readGameState(arenaId);
        if (!hasReadValue(result)) return null;
        return [arenaId, result.value as ClaimInboxArenaState] as const;
      } catch {
        return null;
      }
    }),
  );
  return new Map(
    entries.filter((entry): entry is readonly [string, ClaimInboxArenaState] => entry !== null),
  );
};

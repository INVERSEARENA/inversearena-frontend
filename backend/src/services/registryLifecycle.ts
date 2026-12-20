/**
 * Registry deprecation lifecycle, read from the factory contract (#1688).
 *
 * The factory's registry used to be binary: a token, vault or oracle was
 * either approved or not. The lifecycle adds the middle state — a
 * `Deprecated` integration is no longer accepted for *new* arenas, while the
 * arenas that already use it stay readable and settleable.
 *
 * This module is the backend's single reader for that state. It answers two
 * questions:
 *
 *  - what is the lifecycle state of an integration? (`Active`, `Deprecated`
 *    or `Disabled`), and
 *  - what is the current registry revision? The revision is bumped by the
 *    contract on every lifecycle change and is the cache-invalidation key:
 *    a cached snapshot whose revision no longer matches the on-chain one is
 *    stale and must be rebuilt.
 *
 * Failure semantics: a factory that cannot answer — an RPC failure, or a
 * deployment that predates the lifecycle views — is reported as
 * `available: false` with every entry reading as `Active`. That is the same
 * rule the contract applies to an entry it has no record of (an unknown
 * legacy entry): the integration is treated as active rather than silently
 * withdrawn, so a read outage can never look like a deprecation.
 */
import { Address, xdr } from "@stellar/stellar-sdk";
import type { PrismaClient } from "@prisma/client";
import { env } from "../config/env";
import { getConfiguredNetwork } from "../config/network";
import { getChainReaders } from "./chain";

/** Mirrors the factory contract's `RegistryState` enum (#1688). */
export type RegistryLifecycleState = "Active" | "Deprecated" | "Disabled";

/** Which registry an entry belongs to (#1688). */
export type RegistryKind = "token" | "vault" | "oracle";

/** One integration's lifecycle record. */
export interface RegistryLifecycleEntry {
  kind: RegistryKind;
  address: string;
  state: RegistryLifecycleState;
  /** Ledger timestamp at which the state took effect (`0` = legacy entry). */
  effectiveLedger: number;
  /** Machine-readable reason for the transition. */
  reason: string;
}

/** A snapshot of the registry, stamped with the revision it was read at. */
export interface RegistryLifecycleSnapshot {
  /** The contract's registry revision — the cache-invalidation key. */
  revision: number;
  /** `false` when the factory could not be read at all. */
  available: boolean;
  entries: RegistryLifecycleEntry[];
}

/** The factory's view function for each kind of registry entry. */
const LIFECYCLE_VIEW: Record<RegistryKind, string> = {
  token: "get_token_lifecycle",
  vault: "get_vault_lifecycle",
  oracle: "get_oracle_lifecycle",
};

/** How long a snapshot is served before it is re-read. */
const CACHE_TTL_MS = 30_000;

const VALID_STATES: RegistryLifecycleState[] = ["Active", "Deprecated", "Disabled"];

interface CachedSnapshot {
  snapshot: RegistryLifecycleSnapshot;
  fetchedAt: number;
}

const cache = new Map<string, CachedSnapshot>();

/** Test seam — clears the cached snapshots. */
export function resetRegistryLifecycleCacheForTest(): void {
  cache.clear();
}

/**
 * Decode the factory's `RegistryEntry` struct.
 *
 * A fieldless Rust enum is encoded as a one-element ScVec, so the decoded
 * state arrives as `["Deprecated"]` rather than `"Deprecated"` — the same
 * shape quirk the arena metadata decoder documents.
 */
function decodeEntry(
  kind: RegistryKind,
  address: string,
  raw: unknown,
): RegistryLifecycleEntry {
  const record = (raw ?? {}) as Record<string, unknown>;
  const stateRaw = Array.isArray(record.state) ? record.state[0] : record.state;
  const state = VALID_STATES.find((candidate) => candidate === stateRaw);
  return {
    kind,
    address,
    // An unrecognised state is treated as active rather than as a
    // withdrawal: the contract only ever returns the three states above, so
    // this can only be a decoding problem, not a protocol decision.
    state: state ?? "Active",
    effectiveLedger: Number(record.effective_ledger ?? 0),
    reason: String(record.reason ?? "legacy"),
  };
}

/**
 * Read the factory's registry revision.
 *
 * Returns `0` when the factory cannot answer — a deployment that predates
 * the lifecycle, or an RPC failure. `0` is also the revision of a factory
 * that has never changed a lifecycle, so a client cannot tell the two apart
 * and must fall back to the entry states themselves.
 */
export async function readRegistryRevision(factoryContractId?: string): Promise<number> {
  const contractId = factoryContractId ?? env.ARENA_FACTORY_CONTRACT_ID;
  if (!contractId) return 0;
  try {
    return await getChainReaders().client.call(contractId, "get_registry_revision", [], Number);
  } catch {
    return 0;
  }
}

/**
 * Read the lifecycle of the requested integrations.
 *
 * Returns one entry per requested address, in the order the addresses were
 * given. Integrations the factory has no record of read as `Active` with
 * ledger `0` and reason `legacy` — the same rule the contract applies.
 */
export async function readRegistryLifecycle(input: {
  token?: string | undefined;
  vault?: string | undefined;
  oracle?: string | undefined;
}): Promise<RegistryLifecycleSnapshot> {
  const contractId = env.ARENA_FACTORY_CONTRACT_ID;
  const requested: Array<{ kind: RegistryKind; address: string }> = [];
  if (input.token) requested.push({ kind: "token", address: input.token });
  if (input.vault) requested.push({ kind: "vault", address: input.vault });
  if (input.oracle) requested.push({ kind: "oracle", address: input.oracle });

  if (!contractId || requested.length === 0) {
    return {
      revision: 0,
      available: false,
      entries: requested.map(({ kind, address }) => ({
        kind,
        address,
        state: "Active" as RegistryLifecycleState,
        effectiveLedger: 0,
        reason: "unavailable",
      })),
    };
  }

  const cacheKey = requested.map((entry) => `${entry.kind}:${entry.address}`).join("|");
  const cached = cache.get(cacheKey);
  if (cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
    return cached.snapshot;
  }

  const revision = await readRegistryRevision(contractId);
  const entries = await Promise.all(
    requested.map(async ({ kind, address }) => {
      try {
        return await getChainReaders().client.call(
          contractId,
          LIFECYCLE_VIEW[kind],
          () => [new Address(address).toScVal()],
          (raw) => decodeEntry(kind, address, raw),
        );
      } catch {
        // The factory could not answer for this entry: treat it as active
        // (an unknown legacy entry), never as withdrawn.
        return {
          kind,
          address,
          state: "Active" as RegistryLifecycleState,
          effectiveLedger: 0,
          reason: "unavailable",
        };
      }
    }),
  );

  const snapshot: RegistryLifecycleSnapshot = { revision, available: revision > 0, entries };
  cache.set(cacheKey, { snapshot, fetchedAt: Date.now() });
  return snapshot;
}

/**
 * The lifecycle state of one integration in a snapshot.
 *
 * An integration that is not in the snapshot reads as `Active` — an unknown
 * legacy entry is active, and a snapshot that could not be read must not
 * look like a deprecation.
 */
export function lifecycleStateOf(
  snapshot: RegistryLifecycleSnapshot | null,
  kind: RegistryKind,
  address: string | undefined,
): RegistryLifecycleState {
  if (!snapshot || !address) return "Active";
  const entry = snapshot.entries.find((candidate) => candidate.kind === kind && candidate.address === address);
  return entry?.state ?? "Active";
}

// ── #1973: wind-down of live arenas on a disabled dependency ──────────────

/** `RegistryKind` variant names, as the factory's `count_live_pools_using` takes them. */
const REGISTRY_KIND_VARIANT: Record<RegistryKind, string> = {
  token: "Token",
  vault: "Vault",
  oracle: "Oracle",
};

/** How many live pools the factory still tracks against an integration. */
export async function readLivePoolsUsing(
  kind: RegistryKind,
  address: string,
  factoryContractId: string | undefined = env.ARENA_FACTORY_CONTRACT_ID,
): Promise<number> {
  if (!factoryContractId) return 0;
  return getChainReaders().client.call(
    factoryContractId,
    "count_live_pools_using",
    () => [xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(REGISTRY_KIND_VARIANT[kind])]), new Address(address).toScVal()],
    Number,
  );
}

/** A live arena that has at least one disabled integration. */
export interface WindDownCandidate {
  arenaId: string;
  disabled: Array<{ kind: RegistryKind; address: string; reason: string }>;
}

export interface WindDownReport {
  affected: WindDownCandidate[];
  /** The factory's own tracked-pool count for each disabled integration. */
  exposure: Array<{ kind: RegistryKind; address: string; livePools: number | null }>;
}

/** Arena rows read per database round trip. */
const SCAN_PAGE_SIZE = 200;
const LIVE_ARENA_STATUSES = ["ACTIVE", "PENDING"];

/**
 * Live arenas whose vault, oracle or stake token the registry has disabled.
 *
 * Keyset-paged over the live arenas of the configured network, so memory stays
 * O(page). Each arena costs one `get_pool_config` read; registry reads are
 * shared through the snapshot cache, so a registry shared by many arenas is
 * read once per TTL. An unreadable registry or arena is skipped, never
 * reported as affected: a read outage must not cancel anyone's game.
 */
export async function findArenasToWindDown(prisma: Pick<PrismaClient, "arena">): Promise<WindDownReport> {
  const affected: WindDownCandidate[] = [];
  const seen = new Map<string, { kind: RegistryKind; address: string }>();
  let after: string | undefined;

  for (;;) {
    const page = await prisma.arena.findMany({
      where: { network: getConfiguredNetwork(), status: { in: LIVE_ARENA_STATUSES } },
      select: { id: true },
      orderBy: { id: "asc" },
      take: SCAN_PAGE_SIZE,
      ...(after ? { cursor: { id: after }, skip: 1 } : {}),
    });

    for (const { id } of page) {
      try {
        const config = await getChainReaders().arena.getPoolConfig(id);
        const snapshot = await readRegistryLifecycle({
          token: config.stakeToken,
          vault: config.yieldVault,
          oracle: config.oracleContract,
        });
        const disabled = snapshot.entries.filter((entry) => entry.state === "Disabled");
        if (!snapshot.available || disabled.length === 0) continue;
        affected.push({
          arenaId: id,
          disabled: disabled.map(({ kind, address, reason }) => ({ kind, address, reason })),
        });
        for (const { kind, address } of disabled) seen.set(`${kind}:${address}`, { kind, address });
      } catch {
        // Unreadable arena: leave it for the next scan.
      }
    }

    if (page.length < SCAN_PAGE_SIZE) break;
    after = page[page.length - 1]!.id;
  }

  const exposure = await Promise.all(
    [...seen.values()].map(async ({ kind, address }) => ({
      kind,
      address,
      livePools: await readLivePoolsUsing(kind, address).catch(() => null),
    })),
  );
  return { affected, exposure };
}

export interface WindDownProgress extends WindDownCandidate {
  outcome: "submitted" | "failed";
  error?: string;
}

/**
 * Drive `wind_down` for each affected arena through `submit` (the keeper's
 * signer). One failure never stops the rest: the arena stays `failed` in the
 * returned progress and is picked up again by the next scan, since
 * `wind_down` is idempotent in effect (a cancelled arena refuses a second call).
 */
export async function windDownArenas(
  candidates: WindDownCandidate[],
  submit: (arenaId: string) => Promise<void>,
): Promise<WindDownProgress[]> {
  const progress: WindDownProgress[] = [];
  for (const candidate of candidates) {
    try {
      await submit(candidate.arenaId);
      progress.push({ ...candidate, outcome: "submitted" });
    } catch (error) {
      progress.push({ ...candidate, outcome: "failed", error: error instanceof Error ? error.message : String(error) });
    }
  }
  return progress;
}

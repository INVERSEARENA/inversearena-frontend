/** Reads of the arena factory contract (#1930). */

import { Address, nativeToScVal } from "@stellar/stellar-sdk";
import { readFailureCause, type ContractViewClient } from "./contractViewClient";

/** On-chain lifecycle status of a factory-tracked pool — matches the factory
 * contract's `ArenaStatus` enum (`contract/factory/src/types.rs`). */
export type FactoryArenaStatus = "Pending" | "Active" | "Finished" | "Cancelled";

/**
 * A single pool entry as returned by the factory contract's `get_arenas`
 * view call — matches `ArenaMetadata` (`contract/factory/src/types.rs`).
 */
export interface FactoryArenaMetadata {
  arenaAddress: string;
  poolId: number;
  host: string;
  entryFee: bigint;
  status: FactoryArenaStatus;
  createdAt: number;
}

/**
 * Raised when a page of factory arena metadata cannot be read (RPC failure)
 * or contains a record that fails basic shape validation (malformed/invalid
 * on-chain data). Callers (the backfill worker) must not treat this as "no
 * arenas in this page" — that would silently stop the backfill's cursor from
 * advancing past a page that actually had data.
 */
export class FactoryReadError extends Error {
  constructor(
    readonly reason: string,
    override readonly cause?: unknown,
  ) {
    super(
      `Factory arena read failed: ${reason}` +
        (cause instanceof Error ? ` (${cause.message})` : ""),
    );
    this.name = "FactoryReadError";
  }
}

const CONTRACT_ID_REGEX = /^C[A-Z2-7]{55}$/;

function decodeArenaMetadata(raw: unknown): FactoryArenaMetadata {
  if (!raw || typeof raw !== "object") {
    throw new FactoryReadError("arena metadata entry is not an object");
  }
  const entry = raw as Record<string, unknown>;

  const arenaAddress = entry.arena_address;
  if (typeof arenaAddress !== "string" || !CONTRACT_ID_REGEX.test(arenaAddress)) {
    throw new FactoryReadError(
      `arena_address is not a valid Soroban contract id: ${String(arenaAddress)}`,
    );
  }

  const poolIdRaw = entry.pool_id;
  const poolId = Number(poolIdRaw as bigint | number);
  if (!Number.isInteger(poolId) || poolId <= 0) {
    throw new FactoryReadError(`pool_id is not a positive integer: ${String(poolIdRaw)}`);
  }

  const host = entry.host;
  if (typeof host !== "string" || host.length === 0) {
    throw new FactoryReadError("host is missing or not a string");
  }

  const entryFeeRaw = entry.entry_fee;
  let entryFee: bigint;
  try {
    entryFee = BigInt(entryFeeRaw as bigint | number | string);
  } catch {
    throw new FactoryReadError(`entry_fee is not a valid integer: ${String(entryFeeRaw)}`);
  }

  // `ArenaStatus` (contract/factory/src/types.rs) is a fieldless Rust enum.
  // soroban-sdk's #[contracttype] derive encodes a fieldless enum variant as
  // a one-element ScVec containing the variant's Symbol (`Vec([Symbol("Active")])`),
  // not a bare Symbol — scValToNative therefore decodes it to a one-element
  // array (`["Active"]`), not the string `"Active"`. Comparing `entry.status`
  // directly against a string would never match any real on-chain value and
  // would permanently fail every record. Confirmed empirically against the
  // actual contract encoding (soroban-sdk 22.x) before writing this check.
  const statusRaw = Array.isArray(entry.status) ? entry.status[0] : entry.status;
  const validStatuses: FactoryArenaStatus[] = ["Pending", "Active", "Finished", "Cancelled"];
  const status = validStatuses.find((candidate) => candidate === statusRaw);
  if (!status) {
    throw new FactoryReadError(`status is not a recognized ArenaStatus: ${String(statusRaw)}`);
  }

  const createdAtRaw = entry.created_at;
  const createdAt = Number(createdAtRaw as bigint | number);
  if (!Number.isFinite(createdAt) || createdAt < 0) {
    throw new FactoryReadError(`created_at is not a valid timestamp: ${String(createdAtRaw)}`);
  }

  return { arenaAddress, poolId, host, entryFee, status, createdAt };
}

/**
 * Every method throws on a failed read. Rematch eligibility must not silently
 * pass because a policy view was unreachable: a default `true` would let a
 * delisted token through, and a default `false` would hide the outage (#1572).
 */
export class FactoryReader {
  constructor(private readonly client: ContractViewClient) {}

  /** Is `token` still on the factory's supported-token whitelist? */
  isTokenSupported(factoryContractId: string, token: string): Promise<boolean> {
    return this.readFlag(factoryContractId, "is_token_supported", token);
  }

  /** Is `vault` still an approved vault? */
  isVaultApproved(factoryContractId: string, vault: string): Promise<boolean> {
    return this.readFlag(factoryContractId, "is_approved_vault", vault);
  }

  /** Is `oracle` still an approved oracle? */
  isOracleApproved(factoryContractId: string, oracle: string): Promise<boolean> {
    return this.readFlag(factoryContractId, "is_approved_oracle", oracle);
  }

  /** How many Active pools `host` currently has. */
  getActivePoolCount(factoryContractId: string, host: string): Promise<number> {
    return this.client.call(
      factoryContractId,
      "get_active_pool_count",
      () => [new Address(host).toScVal()],
      Number,
    );
  }

  /** The factory's global `max_active_pools` cap. */
  getMaxActivePools(factoryContractId: string): Promise<number> {
    return this.client.call(factoryContractId, "get_max_active_pools", [], Number);
  }

  /**
   * Read one page of factory-tracked arenas via the factory contract's
   * `get_arenas(offset, limit)` view call (#1391).
   *
   * `offset` is the number of pools to skip (0-indexed); `limit` is clamped to
   * 50 server-side by the contract regardless of what is requested here.
   * Results are ordered by ascending `pool_id`, so the caller can treat
   * `offset + results.length` as the next page's offset and detect the end of
   * the list by getting back fewer than `limit` results (or zero).
   *
   * Throws `FactoryReadError` on any RPC failure or malformed record. A backfill
   * job silently treating "RPC failed" the same as "no arenas here" would
   * advance its cursor past pools it never actually read, permanently losing
   * them.
   */
  async getArenaPage(
    factoryContractId: string,
    offset: number,
    limit: number,
  ): Promise<FactoryArenaMetadata[]> {
    const page = `get_arenas(${offset}, ${limit})`;
    let result: unknown;
    try {
      result = await this.client.call(
        factoryContractId,
        "get_arenas",
        () => [nativeToScVal(offset, { type: "u32" }), nativeToScVal(limit, { type: "u32" })],
        (value) => value,
      );
    } catch (error) {
      throw new FactoryReadError(
        `${page} simulation failed on ${factoryContractId}`,
        readFailureCause(error),
      );
    }

    if (!Array.isArray(result)) {
      throw new FactoryReadError(`${page} returned a non-array result`);
    }
    return result.map((entry) => decodeArenaMetadata(entry));
  }

  private readFlag(factoryContractId: string, fn: string, address: string): Promise<boolean> {
    return this.client.call(factoryContractId, fn, () => [new Address(address).toScVal()], Boolean);
  }
}

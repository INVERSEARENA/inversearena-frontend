/**
 * Pure decoder for treasury-relevant on-chain events (#1511).
 *
 * Split out from `services/treasury/treasuryEventReader.ts` so this module
 * has no dependency on `StellarRpcGateway` (which crosses the
 * frontend/backend package boundary and fails `tsc`'s `rootDir` check — see
 * that file's own doc comment) — keeping this file, and anything that only
 * needs decoding logic (like its own unit tests), independently testable.
 *
 * Deliberately NOT built on `arenaEventDecoder.ts`'s `toArenaProjectionEvent`
 * (the #1382 canonical arena projection): that decoder matches raw event
 * topics against `ARENA_EVENT_TOPICS` (`INIT`, `CFGD`, ..., `RWAYLD` — all
 * uppercase), but the actual deployed arena contract
 * (`contract/arena/src/events.rs`) emits lowercase topics via
 * `symbol_short!(...)` (`"init"`, `"claimed"`, `"fee_upd"`, ...), several of
 * which don't exist in `ARENA_EVENT_TOPICS` at all. `isArenaEventTopic` does
 * an exact string match with no case-folding or translation, so every real
 * event decodes as `ArenaUnknownEvent` — that whole subsystem does not
 * currently see any real on-chain event. This is a separate, larger
 * pre-existing bug, flagged but intentionally not fixed here (see
 * `backend/docs/TREASURY_RECONCILIATION_DESIGN.md` §2).
 *
 * From the arena contract it decodes the two events treasury reconciliation
 * needs:
 *  - `"claimed"` — `(amount: i128, yield_amount: i128)`, keyed by the winner
 *    address topic segment. Emitted once per arena, when the winner calls
 *    `claim()`. This is the one real, on-chain-verified money movement the
 *    reconciliation service has to work with.
 *  - `"fee_upd"` — `new_fee_bps: u32`, keyed by the admin address topic
 *    segment. Lets the service determine which `platform_fee_bps` was in
 *    effect at the ledger a given `claimed` event landed at.
 *
 * And from the fee router (`contract/fee-router`), the two outcomes of a
 * successful `flush` (#1884, see `contract/EVENTS.md`):
 *  - `"FEE_FLSH"` — `(token, total, staking_amount, reserve_amount,
 *    jackpot_amount, treasury_amount)`. The router paid out its whole balance
 *    of `token`. Routers deployed before #1901/#1903 omit the reserve and
 *    jackpot amounts.
 *  - `"FEE_DEFR"` — `(token, deferred_amount)`. The staking pool was empty, so
 *    nothing moved. `deferred_amount` is the balance still held, not a delta:
 *    `flush` can be repeated, so summing these events overcounts.
 */

import { scValToNative, type rpc } from "@stellar/stellar-sdk";

export const TREASURY_EVENT_TOPICS = ["claimed", "fee_upd", "FEE_FLSH", "FEE_DEFR"] as const;
export type TreasuryEventTopic = (typeof TREASURY_EVENT_TOPICS)[number];

interface BaseTreasuryEvent {
  /** Soroban RPC `EventResponse.id` — stable, unique per ledger + event index. */
  id: string;
  contractId: string;
  ledgerSequence: number;
  ledgerClosedAt: string;
  txHash: string;
}

export interface ClaimedTreasuryEvent extends BaseTreasuryEvent {
  topic: "claimed";
  winner: string;
  /** Total transferred to the winner (principal + yield), in atomic units (stroops). */
  amountAtomic: bigint;
  /** The yield-only portion of `amountAtomic` — this is what a platform fee applies to. */
  yieldAmountAtomic: bigint;
}

export interface FeeUpdatedTreasuryEvent extends BaseTreasuryEvent {
  topic: "fee_upd";
  admin: string;
  feeBps: number;
}

/** The fee router paid out its accrued balance of `token`. */
export interface FeeFlushedTreasuryEvent extends BaseTreasuryEvent {
  topic: "FEE_FLSH";
  token: string;
  totalAtomic: bigint;
  stakingAmountAtomic: bigint;
  reserveAmountAtomic: bigint;
  jackpotAmountAtomic: bigint;
  treasuryAmountAtomic: bigint;
}

/** The fee router kept its balance because nobody has staked. No funds moved. */
export interface FeeDeferredTreasuryEvent extends BaseTreasuryEvent {
  topic: "FEE_DEFR";
  token: string;
  /** Snapshot of the balance still accrued in the router. Never sum these. */
  deferredAmountAtomic: bigint;
}

export interface UnknownTreasuryEvent extends BaseTreasuryEvent {
  topic: "unknown";
  rawTopic: string | null;
  reason: string;
}

export type TreasuryEvent =
  | ClaimedTreasuryEvent
  | FeeUpdatedTreasuryEvent
  | FeeFlushedTreasuryEvent
  | FeeDeferredTreasuryEvent
  | UnknownTreasuryEvent;

export function isTreasuryEventTopic(value: string): value is TreasuryEventTopic {
  return (TREASURY_EVENT_TOPICS as readonly string[]).includes(value);
}

/** Element `index` of a fee-router payload, which is always a `(token, ...amounts)` tuple. */
function tupleAmount(value: unknown, index: number): bigint {
  const amount = Array.isArray(value) ? (value as unknown[])[index] : undefined;
  if (typeof amount !== "bigint") throw new Error(`expected an i128 at tuple index ${index}`);
  return amount;
}

/** Decodes a raw Soroban RPC event into a `TreasuryEvent`. Never throws. */
export function toTreasuryEvent(raw: rpc.Api.EventResponse): TreasuryEvent {
  const base: BaseTreasuryEvent = {
    id: raw.id,
    contractId: raw.contractId?.toString() ?? "",
    ledgerSequence: raw.ledger,
    ledgerClosedAt: raw.ledgerClosedAt,
    txHash: raw.txHash,
  };

  let topicString: string;
  try {
    const topicValue = raw.topic[0] !== undefined ? scValToNative(raw.topic[0]) : undefined;
    topicString = typeof topicValue === "string" ? topicValue : String(topicValue ?? "");
  } catch (error) {
    return {
      ...base,
      topic: "unknown",
      rawTopic: null,
      reason: `Failed to decode topic symbol: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  if (!isTreasuryEventTopic(topicString)) {
    return { ...base, topic: "unknown", rawTopic: topicString || null, reason: "Not a treasury-relevant topic" };
  }

  // `topic[1]` (when present) carries the address segment the contract
  // co-published alongside the fixed symbol, e.g. `(symbol_short!("claimed"), winner)`.
  let addressSegment = "";
  try {
    if (raw.topic[1] !== undefined) addressSegment = String(scValToNative(raw.topic[1]));
  } catch {
    // Non-fatal — fall through with an empty address; the event is still
    // decodable and reconciliation can flag the gap rather than dropping it.
  }

  try {
    const value = scValToNative(raw.value);

    if (topicString === "claimed") {
      // Published as `(amount, yield_amount)` — a 2-tuple, decoded as an array.
      const [amount, yieldAmount] = Array.isArray(value) ? value : [value, 0n];
      return {
        ...base,
        topic: "claimed",
        winner: addressSegment,
        amountAtomic: typeof amount === "bigint" ? amount : BigInt(amount as number),
        yieldAmountAtomic: typeof yieldAmount === "bigint" ? yieldAmount : BigInt(yieldAmount as number),
      };
    }

    if (topicString === "FEE_FLSH") {
      const hasDestinations = Array.isArray(value) && value.length > 4;
      return {
        ...base,
        topic: "FEE_FLSH",
        totalAtomic: tupleAmount(value, 1),
        stakingAmountAtomic: tupleAmount(value, 2),
        reserveAmountAtomic: hasDestinations ? tupleAmount(value, 3) : 0n,
        jackpotAmountAtomic: hasDestinations ? tupleAmount(value, 4) : 0n,
        treasuryAmountAtomic: tupleAmount(value, hasDestinations ? 5 : 3),
        token: String(value[0]),
      };
    }

    if (topicString === "FEE_DEFR") {
      return {
        ...base,
        topic: "FEE_DEFR",
        deferredAmountAtomic: tupleAmount(value, 1),
        token: String(value[0]),
      };
    }

    // "fee_upd" — a single u32, decoded as a plain number.
    return {
      ...base,
      topic: "fee_upd",
      admin: addressSegment,
      feeBps: Number(value),
    };
  } catch (error) {
    return {
      ...base,
      topic: "unknown",
      rawTopic: topicString,
      reason: `Failed to decode event payload: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

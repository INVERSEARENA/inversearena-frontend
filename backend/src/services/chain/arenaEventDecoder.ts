/**
 * The typed boundary between raw Soroban RPC event payloads and the
 * projection fold (#1382). Nothing outside this module and
 * `services/projection/*` should touch `xdr.ScVal` or the raw RPC event shape
 * directly; everything downstream consumes `ArenaProjectionEvent`.
 */

import { scValToNative, type rpc } from "@stellar/stellar-sdk";
import {
  ARENA_EVENT_TOPICS,
  isArenaEventTopic,
  type ArenaProjectionEvent,
} from "../projection/arenaEventTypes";

type RawArenaEventTopic = rpc.Api.EventResponse["topic"][number];

/** Decode one indexed topic, guarding against short or malformed events. */
function decodeArenaEventTopic(topic: RawArenaEventTopic | undefined): unknown {
  if (topic === undefined) return undefined;
  return scValToNative(topic);
}

/**
 * Decode a single raw Soroban RPC contract event into a typed
 * `ArenaProjectionEvent`. Never throws: an event whose topic is unrecognized,
 * or whose payload fails to decode, becomes an `ArenaUnknownEvent` so the
 * projection fold can record it as a skip rather than replay grinding to a
 * halt on one malformed event (see docs/projection-checkpoint-replay.md,
 * "Failure behavior").
 */
export function toArenaProjectionEvent(
  raw: rpc.Api.EventResponse,
): ArenaProjectionEvent {
  const base = {
    id: raw.id,
    contractId: raw.contractId?.toString() ?? "",
    ledgerSequence: raw.ledger,
    ledgerClosedAt: raw.ledgerClosedAt,
    txHash: raw.txHash,
  };

  const rawTopicSymbol = raw.topic[0];
  let topicValue: unknown;
  try {
    topicValue = rawTopicSymbol !== undefined ? scValToNative(rawTopicSymbol) : undefined;
  } catch (error) {
    return {
      ...base,
      topic: "UNKNOWN",
      rawTopic: null,
      reason: `Failed to decode topic symbol: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  const topicString = typeof topicValue === "string" ? topicValue : String(topicValue ?? "");

  // #1715 is a normalized (#1607) event: topic[0] is the "arena" namespace,
  // topic[1] the event name, topic[2]/[3] the indexed payer/player. The legacy
  // projection topics below stay untouched; handling is scoped to this new
  // event so old, uppercase-only logs keep decoding exactly as before.
  if (topicString === "arena") {
    try {
      const eventName = String(decodeArenaEventTopic(raw.topic[1]) ?? "");
      if (eventName === "join_spon") {
        const payer = String(decodeArenaEventTopic(raw.topic[2]) ?? "");
        const player = String(decodeArenaEventTopic(raw.topic[3]) ?? "");
        if (!payer || !player) {
          throw new Error("sponsored join is missing payer or player topic");
        }
        const value = scValToNative(raw.value);
        const count = Number(Array.isArray(value) ? value[1] : value);
        return {
          ...base,
          topic: "JOIN_S",
          payer,
          player,
          playerCount: Number.isFinite(count) ? count : null,
        };
      }
    } catch (error) {
      return {
        ...base,
        topic: "UNKNOWN",
        rawTopic: topicString,
        reason: `Failed to decode sponsored join: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    return {
      ...base,
      topic: "UNKNOWN",
      rawTopic: topicString,
      reason: "Normalized arena events are not supported by this projection decoder",
    };
  }

  if (!isArenaEventTopic(topicString)) {
    return {
      ...base,
      topic: "UNKNOWN",
      rawTopic: topicString || null,
      reason: `Unrecognized event topic (expected one of ${ARENA_EVENT_TOPICS.join(", ")})`,
    };
  }

  try {
    const value = scValToNative(raw.value);

    switch (topicString) {
      case "INIT":
        return { ...base, topic: "INIT", admin: String(value) };
      case "CFGD":
        return { ...base, topic: "CFGD" };
      case "START":
        return { ...base, topic: "START" };
      case "FINISH":
        return { ...base, topic: "FINISH" };
      case "JOIN":
        return { ...base, topic: "JOIN", player: String(value) };
      case "JOIN_S":
        // Reached only if the normalized branch above was bypassed; the
        // sponsored payload has no legacy single-address representation.
        return {
          ...base,
          topic: "UNKNOWN",
          rawTopic: topicString,
          reason: "Sponsored joins require the normalized arena/join_spon topics",
        };
      case "CHOICE":
        return { ...base, topic: "CHOICE", player: String(value) };
      case "ELIM":
        return { ...base, topic: "ELIM", player: String(value) };
      case "CLAIMED":
        return { ...base, topic: "CLAIMED", winner: String(value) };
      case "RWAYLD":
        // i128 decodes to a bigint via scValToNative; stringify to preserve
        // precision (see ArenaProjectionState.totalYieldStroops).
        return {
          ...base,
          topic: "RWAYLD",
          amount: typeof value === "bigint" ? value.toString() : String(value),
        };
      default: {
        // Exhaustiveness guard — isArenaEventTopic already narrowed
        // topicString to ArenaEventTopic, so this is unreachable, but keeps
        // the decoder from silently swallowing a future topic added to
        // ARENA_EVENT_TOPICS without a case here.
        const _exhaustive: never = topicString;
        return {
          ...base,
          topic: "UNKNOWN",
          rawTopic: _exhaustive,
          reason: "Topic recognized by isArenaEventTopic but missing a decoder case",
        };
      }
    }
  } catch (error) {
    return {
      ...base,
      topic: "UNKNOWN",
      rawTopic: topicString,
      reason: `Failed to decode event payload: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

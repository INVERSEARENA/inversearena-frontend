/**
 * Fixture tests for the per-contract chain readers (#1930).
 *
 * `fixtures/chain/view-calls.json` pairs base64 ScVal responses with the result
 * the original `onChainReader.ts` produced for them, recorded before it was
 * split, so these double as golden tests that the split changed no behaviour.
 * The payloads are synthetic, encoded the way the contracts encode them.
 */
import { Account, nativeToScVal, xdr, type rpc } from "@stellar/stellar-sdk";
import { createChainReaders, type ChainReaders } from "../../src/services/chain";
import type { ChainRpc } from "../../src/services/chain/contractViewClient";
import cases from "../fixtures/chain/view-calls.json";

const CONTRACT = "CAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526";
const SOURCE = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";

type Response = { retval?: string; error?: string; throw?: string; noResult?: boolean };

function replay(responses: Record<string, Response>): ChainRpc {
  return {
    getAccount: async () => new Account(SOURCE, "1"),
    simulateTransaction: async (tx) => {
      const operation = tx.operations[0] as unknown as { func: xdr.HostFunction };
      const fn = operation.func.invokeContract().functionName().toString();
      const response = responses[fn];
      if (!response) throw new Error(`No recorded response for ${fn}`);
      if (response.throw) throw new Error(response.throw);
      const { error, retval } = response;
      return {
        latestLedger: 100,
        ...(error ? { error } : {}),
        ...(retval ? { result: { retval: xdr.ScVal.fromXDR(retval, "base64") } } : {}),
      } as unknown as rpc.Api.SimulateTransactionResponse;
    },
  };
}

/** Match the recording: bigints tagged, the wall-clock provenance stamp dropped. */
function normalize(value: unknown): unknown {
  if (typeof value === "bigint") return { $bigint: value.toString() };
  if (Array.isArray(value)) return value.map(normalize);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key, entry]) => !(key === "observedAt" && typeof entry === "string"))
      .map(([key, entry]) => [key, normalize(entry)]),
  );
}

describe.each(["arena", "factory", "staking", "oracle", "client"] as const)("%s reads", (name) => {
  it.each(cases.filter((c) => c.reader === name).map((c) => [`${c.method}: ${c.case}`, c] as const))(
    "%s",
    async (_title, recorded) => {
      const readers = createChainReaders(
        replay(recorded.responses as unknown as Record<string, Response>),
      );
      const reader = readers[name as keyof ChainReaders] as unknown as Record<
        string,
        (...args: unknown[]) => Promise<unknown>
      >;

      let actual: unknown;
      try {
        actual = { value: normalize(await reader[recorded.method]!(...recorded.args)) };
      } catch (error) {
        const { name: errorName, message } = error as Error;
        actual = { error: { name: errorName, message } };
      }

      expect(actual).toEqual(recorded.expected);
    },
  );
});

describe("ArenaReader.getEvents", () => {
  const event = (id: string) =>
    ({
      id,
      ledger: 10,
      ledgerClosedAt: "2026-01-01T00:00:00Z",
      txHash: `tx-${id}`,
      topic: [nativeToScVal("START", { type: "symbol" })],
      value: xdr.ScVal.scvVoid(),
    }) as unknown as rpc.Api.EventResponse;
  const readerOver = (getEvents: jest.Mock) =>
    createChainReaders({ ...replay({}), getEvents }).arena;

  it("continues a full page from the response cursor and stops on a short one", async () => {
    const getEvents = jest.fn().mockResolvedValue({
      events: [event("1"), event("2")],
      latestLedger: 99,
      cursor: "next",
    });
    const arena = readerOver(getEvents);

    const full = await arena.getEvents(CONTRACT, { startLedger: 5 }, 2);
    expect(full).toMatchObject({ latestLedger: 99, cursor: "next" });
    expect(full.events.map((e) => e.topic)).toEqual(["START", "START"]);
    expect((await arena.getEvents(CONTRACT, { cursor: "next" }, 3)).cursor).toBeNull();

    const filters = [{ type: "contract", contractIds: [CONTRACT] }];
    expect(getEvents.mock.calls).toEqual([
      [{ filters, startLedger: 5, limit: 2 }],
      [{ filters, cursor: "next", limit: 3 }],
    ]);
  });

  it("throws instead of reporting a failed fetch as no events", async () => {
    const arena = readerOver(jest.fn().mockRejectedValue(new Error("ECONNRESET")));
    await expect(arena.getEvents(CONTRACT, { startLedger: 5 })).rejects.toMatchObject({
      name: "OnChainReadError",
      functionName: "getEvents",
    });
  });
});

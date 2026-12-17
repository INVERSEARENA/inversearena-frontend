/** ContractViewClient plumbing: errors, metrics, coalescing, cancellation (#1930). */
import { Account, nativeToScVal, type rpc } from "@stellar/stellar-sdk";
import * as stellarConfig from "../../src/config/stellarConfig";
import { onChainReadOutcomesTotal } from "../../src/metrics/domains/soroban.metrics";
import { createChainReaders } from "../../src/services/chain";
import {
  ContractViewClient,
  OnChainReadError,
  type ChainRpc,
} from "../../src/services/chain/contractViewClient";
import { setSorobanSimulationSingleFlightForTest } from "../../src/utils/sorobanSimulationSingleFlight";

const CONTRACT = "CAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526";
const SOURCE = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";
const never = () => new Promise<never>(() => {});

function rpcReturning(value: number) {
  return {
    getAccount: jest.fn(async () => new Account(SOURCE, "1")),
    simulateTransaction: jest.fn(
      async () =>
        ({
          latestLedger: 7,
          result: { retval: nativeToScVal(value, { type: "u32" }) },
        }) as unknown as rpc.Api.SimulateTransactionResponse,
    ),
  } satisfies ChainRpc;
}

async function outcomes() {
  return (await onChainReadOutcomesTotal.get()).values.map(({ labels, value }) => ({
    ...labels,
    value,
  }));
}

beforeEach(() => {
  onChainReadOutcomesTotal.reset();
  setSorobanSimulationSingleFlightForTest(null);
});

describe("call", () => {
  it("decodes the value and counts a verified read", async () => {
    const client = new ContractViewClient(rpcReturning(21));
    await expect(client.call(CONTRACT, "answer", [], (v) => Number(v) * 2)).resolves.toBe(42);
    expect(await outcomes()).toEqual([
      { function: "answer", outcome: "verified", retryable: "false", value: 1 },
    ]);
  });

  it("maps RPC and decoder failures to OnChainReadError and counts them", async () => {
    const down = { ...rpcReturning(1), getAccount: () => Promise.reject(new Error("ECONNRESET")) };
    await expect(new ContractViewClient(down).call(CONTRACT, "f", [], Number)).rejects.toThrow(
      new OnChainReadError("f", CONTRACT, new Error("ECONNRESET")),
    );
    const cause = new Error("cannot decode");
    await expect(
      new ContractViewClient(rpcReturning(1)).call(CONTRACT, "g", [], () => {
        throw cause;
      }),
    ).rejects.toMatchObject({ name: "OnChainReadError", functionName: "g", cause });
    expect(await outcomes()).toEqual([
      { function: "f", outcome: "unavailable", retryable: "true", value: 1 },
      { function: "g", outcome: "unavailable", retryable: "false", value: 1 },
    ]);
  });
});

it("refuses to read when a failover RPC URL is off the allowlist", async () => {
  const config = stellarConfig.getStellarConfig();
  const getConfig = jest.spyOn(stellarConfig, "getStellarConfig").mockReturnValue({
    ...config,
    sorobanRpcUrls: [config.sorobanRpcUrl, "https://unlisted.example"],
  });
  const allowed = jest
    .spyOn(stellarConfig, "assertAllowedRpcUrl")
    .mockImplementation((url) => url === config.sorobanRpcUrl);
  try {
    const rpc = rpcReturning(1);
    await expect(new ContractViewClient(rpc).call(CONTRACT, "f", [], Number)).rejects.toThrow(
      "RPC_URL_NOT_ALLOWED",
    );
    expect(rpc.getAccount).not.toHaveBeenCalled();
  } finally {
    getConfig.mockRestore();
    allowed.mockRestore();
  }
});

describe("ledger clock", () => {
  it("coalesces identical reads at one ledger and records it as provenance", async () => {
    const rpc = { ...rpcReturning(5), getLatestLedger: async () => 1234 };
    const client = new ContractViewClient(rpc);
    const reads = await Promise.all([
      client.read(CONTRACT, "f", [], Number),
      client.read(CONTRACT, "f", [], Number),
    ]);
    expect(reads.map((r) => r.provenance.ledgerSequence)).toEqual([1234, 1234]);
    expect(rpc.simulateTransaction).toHaveBeenCalledTimes(1);
  });

  it("neither coalesces nor invents a ledger without one", async () => {
    const rpc = rpcReturning(5);
    const client = new ContractViewClient(rpc);
    const first = await client.read(CONTRACT, "f", [], Number);
    await client.read(CONTRACT, "f", [], Number);
    expect(first.provenance.ledgerSequence).toBeNull();
    expect(rpc.simulateTransaction).toHaveBeenCalledTimes(2);
  });
});

describe("close", () => {
  it.each([
    ["getLatestLedger", { ...rpcReturning(1), getLatestLedger: never }],
    ["getAccount", { ...rpcReturning(1), getAccount: never }],
    ["simulateTransaction", { ...rpcReturning(1), simulateTransaction: never }],
  ])("cancels a read waiting on %s", async (_step, rpc) => {
    const client = new ContractViewClient(rpc);
    const read = client.call(CONTRACT, "f", [], Number);
    const settled = expect(read).rejects.toThrow(/cancelled/);
    await new Promise(setImmediate);
    client.close();
    await settled;
  });

  it("does not start the next request of a cancelled read", async () => {
    let release!: (account: Account) => void;
    const rpc = {
      ...rpcReturning(1),
      getAccount: () => new Promise<Account>((resolve) => (release = resolve)),
    };
    const client = new ContractViewClient(rpc);
    const settled = expect(client.call(CONTRACT, "f", [], Number)).rejects.toThrow(/cancelled/);
    await new Promise(setImmediate);
    client.close();
    release(new Account(SOURCE, "1"));
    await settled;
    await new Promise(setImmediate);
    expect(rpc.simulateTransaction).not.toHaveBeenCalled();
  });

  it("refuses new reads without reporting an empty value", async () => {
    const rpc = rpcReturning(0);
    const { client, arena, factory } = createChainReaders(rpc);
    client.close();
    await expect(arena.getWinner(CONTRACT)).rejects.toThrow(OnChainReadError);
    await expect(factory.getArenaPage(CONTRACT, 0, 50)).rejects.toMatchObject({
      name: "FactoryReadError",
    });
    await expect(arena.readPlayerCount(CONTRACT)).resolves.toMatchObject({
      outcome: "unavailable",
      provenance: { retryable: true },
    });
    expect(rpc.getAccount).not.toHaveBeenCalled();
  });
});

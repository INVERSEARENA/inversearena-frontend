/**
 * Backend side of the dependency wind-down (#1973): find live arenas on a
 * disabled vault/oracle/token and drive `wind_down` for them.
 */
const call = jest.fn();
const getPoolConfig = jest.fn();
jest.mock("../../src/services/chain", () => ({
  getChainReaders: () => ({ client: { call }, arena: { getPoolConfig } }),
}));
jest.mock("../../src/config/env", () => ({ env: { ARENA_FACTORY_CONTRACT_ID: "CFACTORY" } }));
jest.mock("../../src/config/network", () => ({ getConfiguredNetwork: () => "TEST_NETWORK" }));

import {
  findArenasToWindDown,
  resetRegistryLifecycleCacheForTest,
  windDownArenas,
} from "../../src/services/registryLifecycle";

const VIEW_BY_FN: Record<string, string> = {
  get_token_lifecycle: "token",
  get_vault_lifecycle: "vault",
  get_oracle_lifecycle: "oracle",
};

/** Arenas on `vault-bad` read their vault as Disabled; everything else is Active. */
function stubFactory(revision = 7) {
  call.mockImplementation(
    async (_contract: string, fn: string, _args: unknown, decoder: (raw: unknown) => unknown) => {
      if (fn === "get_registry_revision") return revision;
      if (fn === "count_live_pools_using") return 3;
      const kind = VIEW_BY_FN[fn];
      const disabled = kind === "vault" && currentVault === "vault-bad";
      return decoder({ state: [disabled ? "Disabled" : "Active"], effective_ledger: 9, reason: "removed" });
    },
  );
}

let currentVault = "";
function stubArenas(vaultById: Record<string, string>) {
  getPoolConfig.mockImplementation(async (id: string) => {
    currentVault = vaultById[id] ?? "vault-ok";
    return { stakeToken: "token", yieldVault: currentVault, oracleContract: "oracle" };
  });
}

const prismaReturning = (pages: string[][]) => {
  const findMany = jest.fn();
  pages.forEach((ids) => findMany.mockResolvedValueOnce(ids.map((id) => ({ id }))));
  return { arena: { findMany } } as never;
};

beforeEach(() => {
  jest.clearAllMocks();
  resetRegistryLifecycleCacheForTest();
});

describe("findArenasToWindDown", () => {
  it("lists only live arenas with a disabled dependency, with the factory's exposure count", async () => {
    stubFactory();
    stubArenas({ a1: "vault-bad", a2: "vault-ok", a3: "vault-bad" });
    const prisma = prismaReturning([["a1", "a2", "a3"]]);

    const report = await findArenasToWindDown(prisma);

    expect(report.affected.map((a) => a.arenaId)).toEqual(["a1", "a3"]);
    expect(report.affected[0]!.disabled).toEqual([{ kind: "vault", address: "vault-bad", reason: "removed" }]);
    expect(report.exposure).toEqual([{ kind: "vault", address: "vault-bad", livePools: 3 }]);
    expect((prisma as never as { arena: { findMany: jest.Mock } }).arena.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { network: "TEST_NETWORK", status: { in: ["ACTIVE", "PENDING"] } } }),
    );
  });

  it("never reports an arena when the registry cannot be read", async () => {
    stubFactory(0); // revision 0 = unavailable
    stubArenas({ a1: "vault-bad" });

    const report = await findArenasToWindDown(prismaReturning([["a1"]]));

    expect(report.affected).toEqual([]);
  });

  it("skips an arena whose config cannot be read and carries on", async () => {
    stubFactory();
    getPoolConfig.mockRejectedValueOnce(new Error("rpc down"));
    stubArenas({ a2: "vault-bad" });

    const report = await findArenasToWindDown(prismaReturning([["a1", "a2"]]));

    expect(report.affected.map((a) => a.arenaId)).toEqual(["a2"]);
  });

  it("pages through every live arena with a keyset cursor", async () => {
    stubFactory();
    stubArenas({ last: "vault-bad" });
    const full = Array.from({ length: 200 }, (_, i) => `a${String(i).padStart(3, "0")}`);
    const prisma = prismaReturning([full, ["last"]]);

    const report = await findArenasToWindDown(prisma);

    expect(report.affected.map((a) => a.arenaId)).toEqual(["last"]);
    const findMany = (prisma as never as { arena: { findMany: jest.Mock } }).arena.findMany;
    expect(findMany).toHaveBeenCalledTimes(2);
    expect(findMany.mock.calls[1][0]).toEqual(expect.objectContaining({ cursor: { id: "a199" }, skip: 1 }));
  });
});

describe("windDownArenas", () => {
  it("keeps going after a failed submission and reports each outcome", async () => {
    const candidates = ["a1", "a2"].map((arenaId) => ({ arenaId, disabled: [] }));
    const submit = jest.fn().mockRejectedValueOnce(new Error("tx failed")).mockResolvedValueOnce(undefined);

    const progress = await windDownArenas(candidates, submit);

    expect(progress).toEqual([
      { arenaId: "a1", disabled: [], outcome: "failed", error: "tx failed" },
      { arenaId: "a2", disabled: [], outcome: "submitted" },
    ]);
  });
});

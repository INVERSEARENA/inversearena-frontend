import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  buildProofBundle,
  buildRoundProof,
  evidenceBuilder,
  hashArtifact,
  PROOF_ARTIFACT_FORMAT_VERSION,
} from "../../src/proof/core";
import { ProofService } from "../../src/proof/proofService";
import type { ProofStore } from "../../src/proof/storage";

// golden.json was produced by the services that src/proof replaced (#1940).
const fixture = (name: string) =>
  JSON.parse(readFileSync(join(__dirname, "../fixtures/proof", name), "utf8"));
const { round, arena } = fixture("round.json");
const golden = fixture("golden.json");
const generatedAt = new Date("2026-02-01T00:00:00.000Z");

const row = {
  ...round,
  createdAt: new Date(round.createdAt),
  updatedAt: new Date(round.updatedAt),
  metadata: {
    playerChoices: round.playerChoices,
    resolution: round.resolution,
    oracleYield: round.oracleYield,
    randomSeed: round.randomSeed,
  },
};

/** Byte-level comparison, ignoring only the newly added format version. */
const bytes = ({ formatVersion: _added, ...artifact }: Record<string, unknown>) =>
  JSON.stringify(artifact, null, 2);

describe("proof core golden output", () => {
  it("builds the round outcome proof byte-identically", () => {
    const proof = buildRoundProof(
      { ...round, eliminatedPlayers: round.resolution.eliminatedPlayers },
      {
        passphrase: golden.roundProofBundle.network.passphrase,
        arenaContractId: arena.metadata.contractAddress,
      },
      generatedAt,
    );
    expect(JSON.stringify(proof, null, 2)).toBe(JSON.stringify(golden.roundProofBundle, null, 2));
  });

  it("builds the proof bundle and every player's evidence byte-identically", () => {
    const bundle = buildProofBundle(row, generatedAt);
    bundle.bundleHash = hashArtifact(bundle);
    expect(bundle.formatVersion).toBe(PROOF_ARTIFACT_FORMAT_VERSION);
    expect(bytes({ ...bundle })).toBe(bytes(golden.proofBundle));

    const build = evidenceBuilder(bundle);
    for (const [userId, expected] of Object.entries(golden.evidence)) {
      const evidence = build(userId, generatedAt);
      evidence.evidenceHash = hashArtifact(evidence);
      expect(bytes({ ...evidence })).toBe(bytes(expected as Record<string, unknown>));
    }
  });
});

describe("ProofService", () => {
  const store: ProofStore = {
    storeProofBundle: jest.fn(async (bundle) => hashArtifact(bundle)),
    storeDisputeEvidence: jest.fn(async (evidence) => hashArtifact(evidence)),
    getProofBundle: jest.fn(async () => null),
    getDisputeEvidence: jest.fn(async () => null),
  };
  const findUnique = jest.fn(async () => row);
  const service = new ProofService({ round: { findUnique } } as never, store);

  beforeEach(() => jest.clearAllMocks());

  it("derives evidence for all players from one bundle load", async () => {
    const { evidenceHashes } = await service.generateAll(round.id);

    expect(Object.keys(evidenceHashes).sort()).toEqual(["user-a", "user-b", "user-c"]);
    expect(findUnique).toHaveBeenCalledTimes(1);
    expect(store.storeProofBundle).toHaveBeenCalledTimes(1);
    expect(store.storeDisputeEvidence).toHaveBeenCalledTimes(3);
  });

  it("queues one deduplicated job per round and never generates inline", async () => {
    const add = jest.fn(async () => ({ id: `proof-${round.id}` }));

    await expect(service.enqueue({ add } as never, round.id, "manual")).resolves.toBe(`proof-${round.id}`);
    await expect(service.findBundle(round.id)).resolves.toBeNull();
    expect(add).toHaveBeenCalledWith(
      "generate-proofs",
      expect.objectContaining({ roundId: round.id, trigger: "manual" }),
      expect.objectContaining({ jobId: `proof-${round.id}`, removeOnComplete: true }),
    );
    expect(store.storeProofBundle).not.toHaveBeenCalled();
  });
});

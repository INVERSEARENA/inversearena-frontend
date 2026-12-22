/** Every model that can hold personal data is covered by export and erasure (#1927). */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Prisma } from "@prisma/client";
import mongoose from "mongoose";
import { userForeignKeys } from "../../src/services/dataExportService";
import {
  MONGO_USER_DATA,
  POSTGRES_USER_DATA,
  isUserData,
} from "../../src/services/userDataRegistry";
import { renderRetentionPolicyMarkdown } from "../../src/workers/retentionPolicies";

const models = Prisma.dmmf.datamodel.models;

describe("Postgres", () => {
  it("classifies every model in the schema", () => {
    expect(Object.keys(POSTGRES_USER_DATA).sort()).toEqual(models.map(({ name }) => name).sort());
  });

  it.each(models.map(({ name }) => [name, userForeignKeys(name)] as const).filter(([, keys]) => keys.length))(
    "%s: covers its foreign keys to users",
    (name, keys) => {
      const entry = POSTGRES_USER_DATA[name as Prisma.ModelName];
      expect(isUserData(entry) ? entry.linkedBy : []).toEqual(expect.arrayContaining([...keys]));
    },
  );

  it("does not exempt a model with a column that names a user", () => {
    const suspect = /^(user|winner|reporter|follower|following|referrer|referee)Id$|wallet|ownerAddress|creatorAddress|createdBy/i;
    const missed = models.filter(
      ({ name, fields }) =>
        fields.some((field) => field.kind === "scalar" && suspect.test(field.name)) &&
        !isUserData(POSTGRES_USER_DATA[name as Prisma.ModelName]),
    );
    expect(missed.map(({ name }) => name)).toEqual([]);
  });

  it("names only columns that exist", () => {
    for (const { name, fields } of models) {
      const entry = POSTGRES_USER_DATA[name as Prisma.ModelName];
      if (!isUserData(entry)) continue;
      const columns = fields.map((field) => field.name);
      expect(columns).toEqual(
        expect.arrayContaining([
          ...entry.linkedBy,
          ...(entry.omit ?? []),
          ...Object.keys(entry.scrub ?? {}),
        ]),
      );
    }
  });
});

describe("MongoDB", () => {
  const directory = join(__dirname, "../../src/db/models");
  for (const file of readdirSync(directory)) require(join(directory, file));

  it("classifies every model", () => {
    expect(Object.keys(MONGO_USER_DATA).sort()).toEqual(mongoose.modelNames().sort());
  });

  it("names only paths that exist", () => {
    for (const [name, entry] of Object.entries(MONGO_USER_DATA)) {
      if (!isUserData(entry)) continue;
      const { schema } = mongoose.model(name);
      for (const path of [...entry.linkedBy, ...(entry.omit ?? []), ...Object.keys(entry.scrub ?? {})]) {
        expect([name, path, schema.pathType(path)]).not.toContain("adhocOrUndefined");
      }
    }
  });
});

it("keeps DATA_RETENTION_POLICY.md up to date (pnpm retention:docs)", () => {
  const policy = readFileSync(join(__dirname, "../../../docs/DATA_RETENTION_POLICY.md"), "utf8");
  expect(policy).toBe(renderRetentionPolicyMarkdown());
});

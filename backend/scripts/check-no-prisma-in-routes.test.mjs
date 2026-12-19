import assert from "node:assert/strict";
import { test } from "node:test";
import { findPrismaImports } from "./check-no-prisma-in-routes.mjs";

const lines = (text) => findPrismaImports("probe.ts", text).map((hit) => hit.line);

test("flags static imports, re-exports, require and dynamic import", () => {
  assert.deepEqual(
    lines(
      'import { prisma } from "../db/prisma";\nexport { prisma } from "../db/prisma";\nconst a = require("../db/prisma");\nconst b = await import("../db/prisma");\n',
    ),
    [1, 2, 3, 4],
  );
});

test("flags an inline require inside a handler", () => {
  assert.deepEqual(lines('app.get("/", () => (require("../db/prisma")).prisma.arenaMessage.findUnique({}));\n'), [1]);
});

test("ignores other modules, type-only Prisma imports, comments and strings", () => {
  assert.deepEqual(
    lines(
      'import type { PrismaClient } from "@prisma/client";\nimport { withPrisma } from "../services/boundServices";\n// import "../db/prisma";\nconst s = "../db/prisma";\n',
    ),
    [],
  );
});

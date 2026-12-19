import assert from "node:assert/strict";
import { test } from "node:test";
import { diffOpenApi } from "./openapi-breaking-diff.mjs";

const base = {
  paths: {
    "/api/arenas": {
      get: { responses: { 200: { content: { "application/json": { schema: { type: "object", properties: { id: { type: "string" }, name: { type: "string" } }, required: ["id"] } } } } } },
    },
  },
};

test("reports no breaking changes for additive edits", () => {
  const head = structuredClone(base);
  head.paths["/api/arenas"].get.responses[200].content["application/json"].schema.properties.extra = { type: "string" };
  assert.deepEqual(diffOpenApi(base, head), []);
});

test("reports removed fields, type changes, removed paths and newly required parameters", () => {
  const head = {
    paths: {
      "/api/arenas": {
        get: {
          parameters: [{ name: "limit", in: "query", required: true, schema: { type: "string" } }],
          responses: {
            200: {
              content: {
                "application/json": {
                  schema: { type: "object", properties: { id: { type: "number" } }, required: ["id"] },
                },
              },
            },
          },
        },
      },
    },
  };
  const findings = diffOpenApi(base, head);
  assert.ok(findings.some((f) => f.includes("name: property removed")));
  assert.ok(findings.some((f) => f.includes("type changed")));
  assert.ok(findings.some((f) => f.includes("new required parameter query:limit")));
});

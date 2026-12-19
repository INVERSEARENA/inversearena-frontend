import assert from "node:assert/strict";
import test from "node:test";
import { findDirectJwtUsage } from "./check-jwt-usage.mjs";

test("flags direct jsonwebtoken import and jwt.sign/verify/decode calls", () => {
  const sample = [
    'import jwt from "jsonwebtoken";',
    'const t = jwt.sign({ a: 1 }, "secret");',
    'const p = jwt.verify(t, "secret");',
    'const d = jwt.decode(t);',
  ].join("\n");

  const hits = findDirectJwtUsage("src/services/example.ts", sample);
  assert.equal(hits.length, 4);
  assert.deepEqual(
    hits.map((h) => h.detail),
    ['import from "jsonwebtoken"', "jwt.sign()", "jwt.verify()", "jwt.decode()"],
  );
});

test("ignores comments, string literals, and tokenService helpers", () => {
  const sample = [
    '// jwt.sign({ a: 1 }, "secret")',
    'import { signToken, verifyToken } from "./tokenService";',
    'const msg = "never call jwt.verify directly";',
    'const tok = signToken("access", { sub: "u1" });',
    'verifyToken("access", tok);',
  ].join("\n");

  assert.deepEqual(findDirectJwtUsage("src/services/clean.ts", sample), []);
});

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { checkExternalLinks, checkReferences } from "./check-doc-references.mjs";

function withRepo(contents, run) {
  const rootDir = mkdtempSync(join(tmpdir(), "doc-refs-"));
  for (const [file, text] of Object.entries(contents)) {
    mkdirSync(dirname(join(rootDir, file)), { recursive: true });
    writeFileSync(join(rootDir, file), text);
  }
  const files = Object.keys(contents);
  const sources = files.filter((file) => file.endsWith(".md")).map((sourcePath) => ({ sourcePath }));
  return Promise.resolve(run({ rootDir, files, sources })).finally(() =>
    rmSync(rootDir, { recursive: true, force: true }),
  );
}

const code = {
  "backend/src/services/a.ts": "export const parseThing = 1;",
  "contract/arena/src/lib.rs": "// fn renamed_away\npub fn join_arena() {}",
};

test("accepts existing paths and symbols", () =>
  withRepo(
    {
      ...code,
      "contract/DOC.md":
        "`src/services/a.ts` `backend/src/` `arena/src/lib.rs:2` `join_arena()` `parseThing()` `@/shared/x.ts` `application/json`",
    },
    (repo) => assert.deepEqual(checkReferences({ ...repo, allowlist: [] }), []),
  ));

test("reports moved paths and renamed symbols with their line", () =>
  withRepo({ ...code, "contract/DOC.md": "`backend/src/gone.ts`\n\n`renamed_away`" }, (repo) =>
    assert.deepEqual(checkReferences({ ...repo, allowlist: [] }), [
      "contract/DOC.md:1: missing path `backend/src/gone.ts`",
      "contract/DOC.md:3: unknown contract symbol `renamed_away`",
    ]),
  ));

test("honours the allowlist and fenced code", () =>
  withRepo({ "docs/DOC.md": "`old.ts`\n\n```\n`also/gone.ts`\n```\n" }, (repo) =>
    assert.deepEqual(
      checkReferences({ ...repo, allowlist: [{ source: "*", target: "old.ts" }] }),
      [],
    ),
  ));

test("requires a recognised ADR status", () =>
  withRepo({ "docs/adr/0002-x.md": "# X\n\n- Status: Maybe\n" }, (repo) =>
    assert.match(checkReferences({ ...repo, allowlist: [] })[0], /ADR needs/),
  ));

test("external check fails only on definitively dead links", () =>
  withRepo(
    { "docs/DOC.md": "[a](https://a.test/gone) [b](https://a.test/walled) [c](http://localhost:3000)" },
    async (repo) => {
      const fetchImpl = async (url) => ({ ok: false, status: url.endsWith("gone") ? 404 : 403 });
      assert.deepEqual(await checkExternalLinks({ ...repo, allowlist: [], fetchImpl }), [
        "docs/DOC.md:1: unreachable link https://a.test/gone (HTTP 404)",
      ]);
    },
  ));

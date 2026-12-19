# Contributing to InverseArena

## Smart Contract Code Review Checklist

Any PR that modifies a contract function involving the movement of funds, such as token transfers, vault interactions, or prize payouts, must be reviewed for compliance with the Checks-Effects-Interactions (CEI) pattern. Before approving the PR, reviewers must verify the following:

- [ ] **Checks first.** All input validation, auth (`require_auth`), state
  preconditions (e.g. `GameState`), and "already done" guards
  (e.g. `prize_claimed`) run before any state write.
- [ ] **Effects next.** Every persistent storage write that records the
  outcome of the operation (state transitions, flags such as
  `mark_prize_claimed`, counters, balances) is committed *before* any
  cross-contract call.
- [ ] **Interactions last.** Cross-contract calls — token transfers, vault
  withdrawals, oracle reads that can have side effects — happen only after
  all state has been persisted. The function should not write to storage
  after a cross-contract call returns.
- [ ] **No "guard after transfer".** A flag like `prize_claimed` or
  `state = Settled` must never be set after a `token.transfer`,
  `rwa.withdraw_all`, or similar external invocation. A malicious token
  contract could re-enter and replay the operation before the flag is set.
- [ ] **Reentrancy regression test.** Any new or modified fund-moving function
  has a unit test that pre-sets the relevant guard flag (simulating mid-call
  reentry) and asserts the function returns the corresponding `AlreadyX`
  error.

See `contract/arena/src/lib.rs::claim` for the canonical example of this
ordering.

## Snapshot Testing

Soroban stores all `#[contracttype]` values using XDR serialization. A change to a `contracttype` struct (adding, removing, or reordering fields) silently breaks deserialization of existing ledger entries.

To prevent this, we use snapshot tests that assert the XDR serialization of every `contracttype` matches a hard-coded byte array.

### How it works

Every contract (`arena`, `factory`, `payout`, `staking`) has a `snapshot_test.rs` module. These tests:
1. Construct a sample value of a `#[contracttype]`.
2. Serialize it to XDR bytes.
3. Assert that the bytes match a hard-coded expected array.

### Adding new types

When you add a new `#[contracttype]`, you **must** add a corresponding snapshot test in the relevant contract's `snapshot_test.rs`.

### Updating snapshots

If you intentionally make a breaking change to a `contracttype` (e.g., adding a field), the snapshot tests will fail. To update them:
1. Run the tests with nocapture to see the actual bytes:
   ```bash
   cargo test test_snapshots --manifest-path contract/<contract_name>/Cargo.toml -- --nocapture
   ```
2. Copy the "Actual" byte array from the test output.
3. Update the hard-coded byte array in `snapshot_test.rs`.
4. Document why the breaking change was necessary in your pull request.

## Backend tests

Backend tests live under `backend/tests/` in three tiers (#1644):

| Directory | Needs services? | Run with |
| --- | --- | --- |
| `tests/unit/` | no | `pnpm --filter inversearena-backend run test:unit` |
| `tests/integration/` | Postgres + Redis (+ Mongo via `mongodb-memory-server`) | `pnpm --filter inversearena-backend run test:integration` |
| `tests/contract-fixtures/` | no (data only) | — |

Shared helpers are in `tests/helpers/`; shared setup in `tests/setup/`
(`unit-setup.ts` for the unit project, `setup.ts` for integration).
Repository-wide typed protocol fixture builders (`Arena`, `Round`, `Commitment`,
`Transaction`, `CompatibilityManifest`) live in
`frontend/src/shared/lib/testing/protocolFixtures.ts`, are re-exported for
backend tests in `backend/tests/helpers/protocolFixtures.ts`, and have Rust
counterparts in `contract/test-support/fixtures.rs` (see
`docs/design/protocol-fixture-builders.md`).

**Where to put a new test**

- Pure function / service with no I/O → `tests/unit/`
- Anything that touches Prisma, Redis, Mongo, or the HTTP app → `tests/integration/`
- Golden fixtures shared with the contracts → `tests/contract-fixtures/`

A small number of suites run under `node --test` instead of Jest (see
`test:node` in `backend/package.json`). Prefer Jest for new tests.

**CI** (`.github/workflows/backend-ci.yml`) runs `unit` on every PR and
`integration` only after `unit` passes, with Postgres/Redis service containers.

## Local development stack

`make dev` (#1647) is the supported way to get a working app from a clean
clone:

```bash
make dev         # quickstart + contracts + seed + backend + frontend
make dev-reset   # clean slate
make dev-seed    # re-seed arenas only
make dev-doctor  # validate dev stack config without starting services
```

It writes `contract/deployment-manifest.json` (contract ids + network
passphrase) and the `.env` / `.env.local` files the apps auto-load. Do not
commit those generated files. Seed state lives in `scripts/.seed-state.json`.

The dev stack uses Docker Compose with offset ports: Postgres 5433, Redis 6380,
Mongo 27018, Quickstart 8000. Generated env uses `MONGODB_URI`, `PORT=3001`, and
`NEXT_PUBLIC_API_BASE_URL=http://localhost:3001`.

### Distributed tracing (Jaeger)

To inspect OpenTelemetry traces locally across Express, BullMQ, Prisma, Redis,
MongoDB, and Soroban RPC calls:

```bash
docker compose -f docker-compose.dev.yml --profile tracing up -d jaeger
OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318 pnpm --filter inversearena-backend dev
```

Open the Jaeger UI at `http://localhost:16686` and select service
`inversearena-backend`. Tracing is off by default in `NODE_ENV=test` (set
`OTEL_SDK_DISABLED=false` to enable it in tests) and configured via standard
`OTEL_*` environment variables (see `backend/.env.example`).

For a reproducible toolchain, use the devcontainer (`.devcontainer/`, see
`docs/DEVCONTAINER.md`). Pinned versions: Node 20.20.2, npm 10.9.9, pnpm 10.11.1,
Rust 1.96.0 (CI extras nightly-2026-10-01), Stellar CLI 22.6.0,
pre-commit 4.7.0.

Fast checks:

```bash
make check-toolchain
make check-fast
make pr-triage-test
```

Pre-commit hooks are optional; install with `INSTALL_PRE_COMMIT=1`.

## PR workflow

- Use `.github/PULL_REQUEST_TEMPLATE.md`; body checks require a linked issue and all checklist boxes checked.
- Branch from `main`; one issue per branch/PR.
- PRs are labeled by `.github/workflows/pr-labeler.yml` using `.github/labeler.yml`.
- CODEOWNERS routes reviews by area to `@INVERSEARENA/maintainers`.
- Duplicate/stale triage is advisory (comments/labels only), never auto-close.
- Bot authors are exempt from body requirements: `renovate[bot]`, `dependabot[bot]`, `drips-wave`, `github-actions[bot]`.
- Triage workflows use safe `pull_request_target` handling: no PR-head checkout in privileged jobs, no PR-provided code execution in privileged jobs.
- Stale PR escalation mentions `@INVERSEARENA/maintainers`.

| Path | Label(s) | Notes |
| --- | --- | --- |
| `backend/**` | `integration` | `backend` label does not exist upstream |
| `contract/**` | `contracts`, `smart-contract`, `soroban` |  |
| `frontend/**` | `frontend` |  |
| `docs/**`, `**/*.md` | `documentation` |  |
| `tools/**`, `scripts/**`, `Makefile`, dev tooling files | `devx` |  |
| `.github/workflows/**` | `ci` |  |
| `**/tests/**`, `**/*.test.*`, `**/*.spec.*` | `tests`, `testing` |  |

## Documentation portal and mutation checks

The static documentation portal is generated from existing Markdown, the backend OpenAPI document, and contract doc comments. Run `make docs-check` before submitting documentation changes and `make docs-build` to render the site. See `docs/DOCUMENTATION_PORTAL.md`.

Changes to contract state machines or fund-moving paths must add guard tests that survive mutation testing. Run `make contracts-mutants` when `cargo-mutants` is available; see `contract/docs/MUTATION_TESTING.md`.

## Express 5 Migration Notes (#1837)

The backend has migrated to Express 5. Contributors writing new route handlers or middleware should be aware of key differences:

1. **Native Async Error Propagation**:
   - Async route handlers no longer require `asyncHandler` wrappers or boilerplate `try / catch (err) { next(err); }`.
   - Any thrown error or rejected promise inside an `async (req, res) => { ... }` handler is automatically forwarded to the global error handler (`errorHandler.ts`).
   - The legacy `asyncHandler` in `src/middleware/validate.ts` is maintained as a transparent pass-through for backward compatibility.

2. **`req.query` is a Getter**:
   - In Express 5, `req.query` is defined with a getter. Direct assignment (`req.query = ...`) throws in strict mode.
   - Validation middleware (`validateQuery`) parses schemas and stores validated objects on `res.locals.query`, while gracefully maintaining best-effort compatibility for handlers.

3. **Status Codes & Response**:
   - The deprecated `res.send(status)` numeric shorthand has been removed in Express 5. Always use `res.sendStatus(statusCode)` or `res.status(statusCode).send(...)` / `res.status(statusCode).json(...)`.

4. **Path Syntax (path-to-regexp v8)**:
   - Regexp parameters and wildcard paths use updated syntax. Optional parameters are written as `{/:param}` rather than `:param?`.


## API versioning and deprecation headers (#1980)

Backend CI emits the OpenAPI document for the pull request and for `main`,
then runs `scripts/openapi-breaking-diff.mjs`. A breaking change (removed
path/operation/field/response, changed type, narrowed enum, or new required
input) fails CI unless the pull request:

1. has the `api-breaking` label, and
2. adds a `.changeset/*.md` entry describing the change and migration path.

To evolve an API without a breaking change:

- Add new optional fields or endpoints. Never rename or retype an existing field in place.
- Keep existing enum values and response status codes; add new ones alongside them.
- For removals or incompatible changes, publish the replacement first and mark the old
  field/operation deprecated in its OpenAPI description. Send `Deprecation` and `Sunset`
  HTTP response headers on deprecated routes and keep them working for at least one
  minor release. Then remove them in a labelled breaking change with a changeset entry.
- Emit the spec locally with `pnpm openapi:emit -- --out /tmp/openapi.json` and check breaking
  changes against `main` with `pnpm openapi:breaking:check base.json head.json`.

## Local development doctor (#1981)

Run `pnpm doctor` to check Node/pnpm/Rust versions, backend and frontend env
schemas, Postgres/Mongo/Redis connectivity, Soroban RPC passphrase and latest
ledger, contract WASM hashes against `contract/deployment-manifest.json`, and
pending Prisma migrations. Each check prints a pass/warn/fail status with a fix
hint and docs link. Use `pnpm doctor --offline` to skip network checks and
`pnpm doctor --json` for CI output. Doctor reuses `backend/src/config/env.ts` and
`frontend/src/shared/config/env/spec.ts`, so the checks never drift from the
real env schemas. See `README.md` and `.github/workflows/dev-tooling-ci.yml`.

## Conventional Commits & Releases

Pull request titles must follow Conventional Commits with an optional package scope:

- Format: `<type>(<scope>): <summary>` (squash merges preserve the PR title as the commit message)
- Allowed scopes: `frontend`, `backend`, `contracts/<name>`, `ops-cli`, `rate-limit`, `ci`, `docs`, `deps`
- Changesets: Run `pnpm changeset` for user-facing or releasable package changes (docs-only PRs do not require a changeset). Contract releases include WASM hashes from `contract/deployment-manifest.json`.

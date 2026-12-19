# Implementation index

This page collects the durable documentation for features that were previously described in one-off summaries at the repository root. Those summaries were removed so that this directory and the generated docs portal stay authoritative.

| Feature | Removed artifact | Authoritative documentation |
| --- | --- | --- |
| Arena `configure_arena` design | `ACCEPTANCE_CRITERIA_VERIFICATION.md`, `IMPLEMENTATION_SUMMARY.md`, `docs/CONFIGURE_ARENA_TESTS.rs` | [Configure Arena specification](./CONFIGURE_ARENA_SPEC.md) and the generated [arena contract API](../docs-portal/data/contracts/arena.md) |
| Admin dashboard feature module | `IMPLEMENTATION_NOTES.md` | [Admin feature module README](../frontend/src/features/admin/README.md) |
| PgBouncer and role-specific pool sizing | `IMPLEMENTATION_NOTES_PGBOUNCER.md` | [PgBouncer deployment guide](../backend/docs/PGBOUNCER_DEPLOYMENT.md) |
| Async proof bundles and dispute evidence | `IMPLEMENTATION_NOTES_PROOF.md`, `PR_DESCRIPTION_1775_UPDATED.md`, `CONFLICT_RESOLUTION_SUMMARY.md`, `RESOLUTION_COMPLETE.md` | [Proof bundles and dispute evidence](../backend/docs/PROOF_BUNDLES.md) and [Round outcome proof bundles](./round-outcome-proof-bundle.md) |
| Batch web push notifications | `IMPLEMENTATION_NOTES_PUSH.md` | [Web push notifications](../backend/docs/WEB_PUSH_NOTIFICATIONS.md) |
| Referral program | `REFERRAL_IMPLEMENTATION_SUMMARY.md` | [Referral program design](../backend/docs/REFERRAL_PROGRAM_DESIGN.md) |

## Contract API documentation

The contract extraction helpers (`contract/extract.js`, `contract/extract.py`, and the generated `contract/CONTRACTS.md`) were replaced by the docs portal generator:

```sh
node docs-portal/scripts/generate-contract-docs.mjs
```

The generated pages live under [docs-portal/data/contracts/](../docs-portal/data/contracts/index.md).

## Repository hygiene

The repository root is restricted to the entries listed in [scripts/repo-hygiene-allowlist.json](../scripts/repo-hygiene-allowlist.json). `node scripts/check-repo-hygiene.mjs` fails on unexpected root entries and on committed build output (`target/`, `.next/`, `dist/`). Put one-off PR descriptions, conflict notes, and implementation summaries in the pull request body or in `docs/` instead of the root.

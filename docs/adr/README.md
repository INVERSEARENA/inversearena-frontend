# Architecture Decision Records

An ADR records one decision: its context, what was chosen and what follows from it.

- File name: `docs/adr/NNNN-title.md`, numbered in order. Numbers are never reused.
- Start from [the template](template.md).
- Every ADR has a `- Status:` line: `Proposed`, `Accepted`, `Rejected`, `Deprecated` or `Superseded by NNNN`. CI rejects any other value.
- Accepted ADRs are not rewritten. A changed decision gets a new ADR, and the old one is marked superseded.

## Records

| ADR | Status |
|---|---|
| [0001 Record architecture decisions](0001-record-architecture-decisions.md) | Accepted |

## Earlier design notes

Written before ADRs and kept where they are. "Accepted" here means the design is
implemented in the repository; the notes themselves declare no status.

| Design note | Status |
|---|---|
| [Design Note — Issues #1411, #1412, #1413, #1414](../DESIGN_NOTE_1411_1412_1413_1414.md) | Accepted |
| [Audit and Polling Boundary Design](../DESIGN_NOTE_AUDIT_AND_POLLING.md) | Accepted |
| [Performance Wave 4 Design Note](../DESIGN_NOTE_PERFORMANCE_WAVE4.md) | Accepted |
| [Contract Deployment Manifest Generation and Validation Design](../CONTRACT_DEPLOYMENT_MANIFEST_DESIGN.md) | Accepted |
| [Keyset Pagination Architecture & Compatibility Design](../KEYSET_PAGINATION_DESIGN.md) | Accepted |
| [Pull-Request Performance Budgets with Baseline Artifacts](../PERFORMANCE_BUDGETS_DESIGN.md) | Accepted |
| [Commit Receipt — Design Note](../../backend/docs/COMMIT_RECEIPT_DESIGN.md) | Accepted |
| [Player Dispute Evidence Package — Design Note](../../backend/docs/DISPUTE_EVIDENCE_PACKAGE_DESIGN.md) | Accepted |
| [Oracle Freshness Policy — Design Note](../../backend/docs/ORACLE_FRESHNESS_POLICY_DESIGN.md) | Accepted |
| [Referral Program Design](../../backend/docs/REFERRAL_PROGRAM_DESIGN.md) | Accepted |
| [Protocol Treasury Accounting & Fee Reconciliation — Design Note](../../backend/docs/TREASURY_RECONCILIATION_DESIGN.md) | Accepted |
| [Arena boundary reliability](../design/arena-boundary-reliability.md) | Accepted |
| [Arena operations visibility: change feed, portfolio risk, replay timeline](../design/arena-operations-visibility.md) | Accepted |
| [Bounded Concurrency and Backpressure for Arena Polling (#1433)](../design/arena-polling-concurrency.md) | Accepted |
| [Arena Watchlist Synchronized to Authenticated Profiles (#1402)](../design/arena-watchlist.md) | Accepted |
| [Boundary and domain ownership](../design/boundary-domain-ownership.md) | Accepted |
| [Design note: dependency threat gate (#1457)](../design/dependency-threat-gate.md) | Accepted |
| [Design note: schema-level limits for untrusted metadata and event payloads (#1455)](../design/payload-limits.md) | Accepted |
| [Repository-Wide Protocol Fixture Builders Design Note (#1464)](../design/protocol-fixture-builders.md) | Accepted |
| [Release Preflight Design Note (#1465)](../design/release-preflight.md) | Accepted |
| [Design note: secret rotation readiness for JWT and webhook keys (#1456)](../design/secret-rotation.md) | Accepted |
| [Signed Server-Time Synchronization (#1401)](../design/server-time-sync.md) | Accepted |
| [Design note: transaction status access & enumeration resistance (#1454)](../design/transaction-access.md) | Accepted |
| [Transaction Simulation Diagnostics (#1400)](../design/transaction-diagnostics.md) | Accepted |

# 0001. Record architecture decisions

- Status: Accepted
- Date: 2026-12-19
- Issues: #1960

## Context

Decisions were spread across design notes with no shared structure or status, so a
reader could not tell which ones still held.

## Decision

New decisions are recorded as ADRs in `docs/adr/`, following
[the template](template.md). Earlier design notes stay in place and are listed in
[the index](README.md).

## Consequences

Each decision has one home and a status. CI checks the status line, and the
documentation reference checker (`scripts/check-doc-references.mjs`) keeps the
paths an ADR cites from going stale.

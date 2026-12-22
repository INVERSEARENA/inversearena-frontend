# Architecture

This document summarizes the live architecture of the repository as implemented in the current codebase.

## 1. System Overview
 
```mermaid
flowchart TD
  U[Player / Admin Browser] --> F[Frontend: Next.js App]
  F -->|REST + SSE| B[Backend: Express API]
  B -->|Prisma| DB[(PostgreSQL)]
  B -->|Jobs| Q[BullMQ / Worker Loop]
  B -->|RPC + XDR| S[Soroban / Stellar Network]
  Q --> S
  F -->|Wallet signing| W[Freighter / Stellar Wallet]
```

The frontend owns presentation, wallet connection, and client-side state. The backend owns persistence, authorization, round resolution, payout execution, and the arena stream endpoints. Prisma maps the domain objects into PostgreSQL tables.

## 2. Contract State Machine

The current backend round lifecycle is implemented in `backend/src/services/roundService.ts`.

```mermaid
stateDiagram-v2
  [*] --> OPEN
  OPEN --> CLOSED: closeRound
  CLOSED --> RESOLVED: resolveRound
  RESOLVED --> SETTLED: payout worker / settlement step
  SETTLED --> [*]
```

Guards in the service prevent illegal transitions:

- `closeRound` only accepts `OPEN`
- `resolveRound` accepts `OPEN` or `CLOSED`
- settlement is modeled in the schema and docs, and downstream payout processing consumes the resolved result

### 2.1 Arena Round Schedule Timing & Phase Lifecycle (#1836)

Timing within an active arena round is managed deterministically via `RoundSchedule { started_at, commit_deadline, reveal_deadline, paused_total }`:

```mermaid
stateDiagram-v2
  [*] --> Commit: start_round(duration) [now < commit_deadline]
  Commit --> Reveal: commit_deadline reached [now >= commit_deadline]
  Reveal --> Resolved: resolve_round() [now >= reveal_deadline / commit_deadline]
  Reveal --> Expired: expire_arena() [now > expiry_at = commit_deadline + 86400s]
  Resolved --> [*]
  Expired --> [*]
```

- **Commit Phase** (`now >= started_at && now < commit_deadline`): Players submit binary choices hashed with a salt.
- **Reveal Phase** (`now >= commit_deadline && now <= reveal_deadline`): Players reveal choices with salt; resolution is locked until reveals complete.
- **Resolution** (`now >= reveal_deadline`): Admin or permissionless keeper (`now >= reveal_deadline + HOST_GRACE_SECONDS`) triggers elimination and payout calculations.
- **Expiry Guard** (`now > commit_deadline + EXPIRY_GRACE_SECONDS`): If abandoned or unresolvable, players can trigger pull-based emergency refunds.

## 3. Round Resolution Flow

```mermaid
sequenceDiagram
  participant UI as Frontend
  participant API as Backend API
  participant DB as PostgreSQL
  participant CH as Soroban / Stellar

  UI->>API: submit choice / trigger round resolve
  API->>DB: load round + arena data
  API->>CH: compute or submit contract action
  CH-->>API: resolution result
  API->>DB: persist round metadata + elimination logs
  API-->>UI: updated state
  UI->>UI: refresh arena view / overlays
```

The arena page currently consumes live updates through an SSE stream at `GET /api/arenas/:id/stream` and falls back to local demo data when no demo arena ID is configured.

## 4. Payment Worker Pipeline

The payout flow is implemented around `backend/src/services/paymentService.ts`, the transaction repository, and the worker loop.

```mermaid
stateDiagram-v2
  [*] --> built
  built --> awaiting_signature: external signing required
  built --> queued: hot signer enabled
  awaiting_signature --> queued: signed XDR received
  queued --> submitted: worker submits to Soroban
  submitted --> confirmed: ledger confirmation
  submitted --> failed: max retries or terminal error
  confirmed --> [*]
  failed --> [*]
```

The worker uses the configured Soroban RPC client and a circuit breaker so submission failures do not cascade into the rest of the system.

Two more loops share this pipeline rather than growing parallel payment paths. The jackpot award worker (#1903) claims pending `JackpotAward` rows (unique per jackpot/arena/winner, created only after verified settlement) and submits them through `paymentService` with deterministic idempotency keys, honouring the payout daily cap; awards stay `pending` with a visible reason when the funded on-chain jackpot balance is short, and move to `paid` only with a recorded tx hash. The vault shortfall worker (#1637, #1901) compares each arena's on-chain vault balance with its open payout obligations and, when coverage drops below 1, computes a reserve-cover proposal clamped by the on-chain reserve's per-arena/per-day caps and funded balance; execution stays with operators through the ops CLI's `vault cover`, which dry-runs the contract call unless `--submit` is passed.

## 5. Auth Flow

The wallet auth path is handled by `backend/src/middleware/auth.ts` and the frontend wallet hook.

```mermaid
sequenceDiagram
  participant UI as Frontend
  participant AUTH as Backend Auth Router
  participant JWT as JWT / Access Token

  UI->>AUTH: request nonce / sign challenge
  AUTH-->>UI: nonce or challenge payload
  UI->>UI: wallet signs challenge
  UI->>AUTH: signed payload
  AUTH-->>UI: access token
  UI->>UI: store auth state and use Bearer token
```

`requireAuth` decodes the access token and attaches `req.user.walletAddress`, which is then used by arena and pool creation endpoints.

## 6. RWA Yield Flow

The yield path is described in `docs/RWA_YIELD_FLOW.md` and is reflected in the frontend game copy and backend round statistics.

```mermaid
flowchart LR
  A[Player stake] --> B[Pool / Arena contract]
  B --> C[RWA vault / yield instrument]
  C --> D[Yield accrues over time]
  D --> E[Round resolution]
  E --> F[Winner payout = principal + yield]
```

The backend stores the round and elimination metadata required to reconstruct the yield flow and leaderboard outcomes.

## 7. Data Model

The Prisma schema is defined in `backend/prisma/schema.prisma`.

```mermaid
erDiagram
  USER ||--o{ TRANSACTION : has
  USER ||--o{ ELIMINATION_LOG : triggers
  ARENA ||--o{ POOL : contains
  ARENA ||--o{ ROUND : contains
  ROUND ||--o{ ELIMINATION_LOG : records

  USER {
    string id
    string walletAddress
  }

  ARENA {
    string id
    json metadata
    datetime createdAt
    datetime updatedAt
  }

  POOL {
    string id
    string arenaId
    float stakeAmount
  }

  ROUND {
    string id
    string arenaId
    int roundNumber
    string state
    json metadata
  }

  ELIMINATION_LOG {
    string id
    string roundId
    string userId
    string reason
    datetime eliminatedAt
  }
```

Responsible-play limits (#1902) add `PlayerLimits` (one row per user — shared across that user's wallets — holding daily/weekly/monthly spend maps, a concurrent-arena cap, self-exclusion until, and staged limit increases behind a cooling-off delay) and the append-only `PlayerSpendEntry` ledger keyed by `(userId, arenaId)` so join-intent retries never double-count a budget. Jackpot awards (#1903) gained a `(jackpotId, arenaId, winnerId)` unique index plus payout idempotency, destination, failure-reason and attempt columns, and jackpots carry the funded on-chain balance and its reconciliation stamp.

## 8. Frontend Layout

`frontend/src` is organised by domain (#1598). Every module has one owner, and imports follow a fixed direction.

```text
frontend/src/
  app/                    Next.js routes; compose features and shared code
  components/             UI used across routes
  features/<domain>/      one directory per domain: arena, wallet, profile, pools, …
    api/                  RPC, HTTP and storage access
    hooks/                React hooks
    components/           domain UI
    model/                types, stores, constants and pure domain logic
    index.ts              public API: the only entry point other features may import
  shared/
    config/               runtime configuration (stellarConfig, csp, arenaConstants)
    lib/                  framework-agnostic utilities and generic hooks
    lib/stellar/          Soroban / Horizon access layer used by every feature
                           (including the shared wallet-balance cache, #1625 —
                           see frontend/docs/BALANCE_CACHE.md)
  test/                   test doubles and fixtures (mock factories, sample data)
  __mocks__/              Jest module mocks
```

```mermaid
flowchart LR
  APP[app/ + components/] --> F[features/*]
  APP --> S[shared/]
  F -->|index.ts only| F2[other features]
  F --> S
  T[tests] --> TD[test/ + __mocks__/]
```

Rules, enforced by `import/no-restricted-paths` in `frontend/eslint.config.mjs`:

- A feature imports another feature only through `@/features/<name>` (its `index.ts`), never its `api/`, `hooks/`, `components/` or `model/` internals.
- `shared/` never imports from `features/`.
- Production code never imports `test/` or `__mocks__/`; tests may.

Imports use the `@/` alias (`tsconfig.json` and Jest's `moduleNameMapper` both map it to `src/`), except for siblings in the same directory. Tests live in a `__tests__/` directory beside the module they cover. Data a production page renders in demo mode (for example `mockHome`, `mockProfile`) is production code and stays in its feature or `shared/lib`; only test doubles move to `test/`. Network statistics are never mocked in production (#1904): `mockNetworkStats` lives in `src/test/`, the dashboard and games panels use `useNetworkStats`, and `no-restricted-imports` blocks reintroducing the mock under `app/` or `features/`.

Responsible-play settings (#1902) render under the profile (`PlayerLimitsSettings`, backed by `usePlayerLimits` on the shared query cache) and the join funding panel discloses the remaining budget before a join is signed (`JoinBudgetNotice`). Jackpot awards (#1903) render in the profile (`JackpotAwardsPanel`, backed by `useJackpotAwards`) with payout status, failure reason and the payout transaction link.

A module that nothing in production imports is removed unless it is recent work awaiting integration; `knip --production` lists the remainder. When adding a domain, create `features/<name>/` with the subdirectories it needs; the lint zones are derived from the directory, so no configuration changes.

## Related Files

- [`backend/src/routes/arenas.ts`](backend/src/routes/arenas.ts)
- [`backend/src/services/arenaService.ts`](backend/src/services/arenaService.ts)
- [`backend/src/services/roundService.ts`](backend/src/services/roundService.ts)
- [`backend/src/services/paymentService.ts`](backend/src/services/paymentService.ts)
- [`frontend/src/app/arena/page.tsx`](frontend/src/app/arena/page.tsx)
- [`frontend/src/features/arena/hooks/useArenaStream.ts`](frontend/src/features/arena/hooks/useArenaStream.ts)


## 9. Payout Pipeline

```mermaid
flowchart LR
  plan["plan (pure, payouts/stages.ts)"] --> build["build (StellarPayoutBuilder)"]
  build --> sign["sign (Signer)"]
  sign --> submit["submit (Submitter)"]
  submit --> reconcile["reconcile (txReconciler)"]
  reconcile -. "status writes" .-> sm["TransactionStateMachine"]
```

Stages are named by `PAYOUT_STAGES`. Payout status writes are meant to go through `TransactionStateMachine`; the migration of the remaining direct writes is still open (#1943).

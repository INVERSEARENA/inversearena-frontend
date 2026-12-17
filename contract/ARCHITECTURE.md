# Inverse Arena Contract Architecture

> **RWA Yield Flow:** For a complete end-to-end explanation of how entry fees are converted to USDY, how yield accrues, and how the winner's payout is calculated, see [docs/RWA_YIELD_FLOW.md](../docs/RWA_YIELD_FLOW.md).

This document describes how the Soroban contracts in `contract/` fit together, which components trust each other, and where authority lives today.

It is meant to help:
- contributors understand the end-to-end contract flow
- reviewers reason about security boundaries
- frontend and backend developers map client calls to on-chain entrypoints

## Contract Inventory

| Contract | Primary role | Current responsibility |
| --- | --- | --- |
| `factory` | Pool creation and protocol administration | Maintains admin state, host whitelist, arena WASM hash, minimum stake rules, and emits pool creation events |
| `arena` | Round lifecycle and game state | Stores round configuration, player submissions, timeout state, pause flag, admin controls, and upgrade timelock |
| `staking` | Protocol staking | Intended to accept XLM staking deposits and track staker shares; currently still minimal in this repo |
| `payout` | Winnings distribution | Records idempotent payout executions and exposes payout lookup helpers |
| `reserve` | Protocol shortfall reserve | Holds a fee-funded balance and pays governed, capped `cover` top-ups into an arena's settlement pool (#1901) |
| External token contracts | Asset movement | XLM SAC and token contracts used by frontend transaction builders for stake and pool-related flows |

## System Overview

```mermaid
flowchart LR
    User["Player / Host / Admin"]
    Frontend["Next.js frontend"]
    Factory["Factory contract"]
    Arena["Arena contract"]
    Staking["Staking contract"]
    Payout["Payout contract"]
    XLM["XLM SAC / token contracts"]

    User --> Frontend
    Frontend --> Factory
    Frontend --> Arena
    Frontend --> Staking
    Frontend --> Payout

    Factory -. configures deployment policy .-> Arena
    Factory -. sets arena WASM hash / pool creation rules .-> Arena

    Arena -. winner / settlement data .-> Payout
    Staking -. yield source / asset transfer .-> XLM
    Frontend -. asset-based transactions .-> XLM
```

## Inter-Contract Call Diagram

The current codebase is still early-stage: the contracts are mostly coordinated by off-chain callers rather than making many direct cross-contract invocations. The key interaction pattern is therefore orchestrated flow, not deep contract-to-contract execution.

```mermaid
sequenceDiagram
    participant U as User
    participant F as Frontend / Off-chain orchestrator
    participant FC as Factory
    participant AC as Arena
    participant SC as Staking
    participant PC as Payout
    participant TC as XLM SAC / token contract

    U->>F: Create pool / join / submit / claim / stake
    F->>FC: create_pool(...) and admin config calls
    FC-->>F: pool created event / validation outcome

    F->>AC: init(), start_round(), submit_choice(), timeout_round(), claim()
    AC-->>F: round state, choice state, claim result

    F->>SC: stake(staker, amount) (target design)
    SC->>TC: transfer / protocol stake
    TC-->>SC: asset movement result

    F->>PC: distribute_winnings(...)
    PC-->>F: payout recorded / payout lookup
```

## Data Flow

1. A host or admin uses the `factory` contract to set deployment parameters and create a pool.
2. The frontend treats the resulting arena as the primary gameplay contract and calls `arena` entrypoints for round progression.
3. Players submit choices to `arena`, which stores per-round submissions in persistent storage.
4. After a winner is known, payout handling is expected to move through `payout`, which records idempotent payout execution.
5. Staking-related user flows are expected to route through `staking`, which in turn interacts with XLM or other Stellar asset contracts.

## Trust Boundaries

```mermaid
flowchart TB
    subgraph OffChain["Off-chain trusted callers"]
        Frontend["Frontend / operator services"]
        Admin["Admin"]
        Hosts["Whitelisted hosts"]
        Users["Players"]
    end

    subgraph OnChain["On-chain contracts in this repo"]
        Factory["Factory"]
        Arena["Arena"]
        Staking["Staking"]
        Payout["Payout"]
    end

    subgraph External["External contracts / network"]
        Tokens["XLM SAC and token contracts"]
    end

    Frontend --> Factory
    Frontend --> Arena
    Frontend --> Staking
    Frontend --> Payout

    Admin --> Factory
    Admin --> Arena
    Hosts --> Factory
    Users --> Arena
    Users --> Staking

    Staking --> Tokens
```

Trust notes:
- `factory`, `arena`, `staking`, and `payout` are separate contracts with separate storage domains.
- The frontend is a coordinator and must not be treated as an authority boundary by itself; each contract must still enforce auth and state rules on-chain.
- External token contracts are outside this repository and should be treated as integration dependencies, not internal trusted logic.
- Cross-contract assumptions should stay narrow: emit data and persist state explicitly instead of assuming shared storage or implicit trust.

## Ownership And Upgrade Authority

### Factory

- Uses an `ADMIN` instance key.
- The admin can:
  - change admin
  - set the arena WASM hash
  - manage the host whitelist
  - update minimum stake rules
  - propose, execute, and cancel upgrades through the timelock flow

### Arena

- Has a separate `ADMIN` instance key from the factory. It is the arena's
  **host** role, and it is stored in `ArenaConfig.admin` — the field keeps its
  original name so the stored layout of every already-deployed arena stays
  readable.
- The **host** can:
  - hand the role on (`propose_admin` / `accept_admin`, with the alias
    `change_admin`)
  - configure the lobby (`configure_player_limits`, `configure_leaderboard_limit`)
  - moderate the lobby (`ban_player`, `unban_player`)
  - cancel an arena that has not started (`cancel_arena`)
  - run the game (`start_round`, `start_next_round`, `resolve_round`)
- The **protocol admin** can:
  - propose, execute, and cancel upgrades
  - set the platform fee
  - set the oracle freshness policy
  - pause and unpause the contract
  - force-cancel a started arena (`force_cancel_arena`)
- The protocol admin is **not** a separate key on the arena: the arena reads
  the deploying factory's current admin (`factory.admin()`) at the moment the
  authority is exercised. A factory-level admin rotation
  (`factory.propose_admin` / `factory.accept_admin`) therefore withdraws the
  old admin's powers over every arena at once, with no per-arena bookkeeping.
  An arena whose factory cannot answer has no protocol admin, and its
  protocol-only entry points fail with `ArenaError::NoProtocolAdmin` rather
  than falling back to the host.
- A pause is **time-boxed**: it stops blocking after
  `MAX_PAUSE_DURATION_SECONDS` (24 h). A protocol pause can therefore never
  hold an arena — or the entry fees in it — shut indefinitely, and
  `pause_expired` reports when the bound has been reached. A pause recorded
  before the role split carries no timestamp and is treated as already
  expired, so an unbounded legacy pause cannot lock player funds.
- Gameplay entrypoints like `start_round` and `timeout_round` are intentionally callable by non-admin actors, but still guarded by contract state.

### Host inactivity liveness

An active round remains host-controlled until its configured deadline plus
`HOST_GRACE_SECONDS` (one hour). After that point, `resolve_round` is
permissionless. Between rounds, `start_next_round(caller)` is permissionless
after the same grace period and reuses the stored round duration. Both keeper
paths remain blocked while the arena is paused, and transition events identify
host versus keeper initiation. This lets a live arena reach its normal winner
state even if its host disappears.

### Payout

- Has its own admin key.
- Winnings distribution is controlled by admin-gated payout execution.

### Staking

- The current contract is still a placeholder, so its final ownership model is not fully implemented yet.
- Based on the architecture direction, it should define admin or operator authority explicitly before handling real funds.

## Authority Model Summary

### Arena role matrix (#1629)

| Capability | Factory admin (= arena protocol admin) | Arena host | Player | Anyone |
| --- | --- | --- | --- | --- |
| Set or rotate the host role | No | Yes | No | No |
| Configure the lobby (player limits, leaderboard limit) | No | Yes | No | No |
| Moderate the lobby (ban / unban) | No | Yes | No | No |
| Cancel an unstarted arena | No | Yes | No | No |
| Start a round | No | Yes | No | No |
| Start the next round after the host missed the grace period | No | No | No | Yes (self-authorised caller) |
| Resolve a round | No | Yes (or a keeper after the grace period) | No | Yes, after the grace period |
| Upgrade the arena WASM | Yes | No | No | No |
| Set the platform fee | Yes | No | No | No |
| Set the oracle freshness policy | Yes | No | No | No |
| Pause / unpause the arena | Yes | No | No | No |
| Force-cancel a started arena | Yes | No | No | No |
| Join, commit, reveal | No | No | Yes | No |
| Claim a prize or refund | No | No | Yes | No |

### Other contracts

| Capability | Factory admin | Arena host | Payout admin | Player | Whitelisted host |
| --- | --- | --- | --- | --- | --- |
| Set or rotate admin | Yes | Yes | Yes | No | No |
| Upgrade contract | Yes | No | Not implemented yet | No | No |
| Create pool | Yes | No | No | No | Yes |
| Start or timeout round | No | No special admin requirement | No | Yes, if rules allow | Yes, if rules allow |
| Submit round choice | No | No | No | Yes | No |
| Distribute winnings | No | No | Yes | No | No |
| Stake XLM | No | No | No | Yes | No |

## Registry Deprecation Lifecycle (#1688)

The factory's registry of stake tokens, yield vaults and oracles is no longer
binary. Each approved integration carries a lifecycle record:

| State | New arenas | Existing arenas |
| --- | --- | --- |
| `Active` | accepted | fully supported |
| `Deprecated` | refused (`DeprecatedIntegration`, 24) | fully supported — the settlement path never consults the lifecycle |
| `Disabled` | refused | supported while liabilities are open; refused with `OutstandingLiabilities` (25) once the last live pool settles |

An integration the factory has no record of reads as `Active` (ledger `0`,
reason `legacy`), so approvals that predate the lifecycle keep working and a
read failure never looks like a deprecation.

- The record lives at `DataKey::{Vault,Oracle,Token}Lifecycle(Address)`; the
  registry revision at `DataKey::RegistryRevision` is bumped on every
  transition and is the cache-invalidation key for the backend and the
  clients.
- `DataKey::PoolIntegration(u32)` records the integration of each pool and
  `DataKey::LiveUse(kind, address)` counts the pools that are still live.
  `update_arena_status` releases the liability when an arena reaches
  `Finished` or `Cancelled`.
- The emergency removal path (`remove_approved_vault` and friends) disables
  an integration unconditionally; it bypasses the liability guard on purpose
  and must be followed by a manual audit of the pools that were still live.

See `docs/registry-lifecycle.md` for the operator runbook.

## Fee Routing And Shortfall Coverage (#1901, #1903)

The fee router splits every flush of accumulated arena fees. Staking keeps its
existing share and timelocked governance; two new destinations are funded from
the same flush:

- `reserve_share_bps` routes into the `reserve` contract (#1901).
- `jackpot_share_bps` routes into the on-chain jackpot funding destination
  (#1903), whose balance the backend reconciles against the jackpot ledger.

Both destination shares are governed through
`propose_destination_share`/`commit_destination_share` with a one-week timelock,
and `commit_destination_share` re-validates the *whole* split — staking plus
reserve plus jackpot — against 100%, so no combination of individually valid
proposals can route more than a full flush. A flush with a non-zero destination
share whose contract address is unset defers with `DestinationNotSet`; the
balance is preserved rather than silently re-routed to the treasury.

The `reserve` contract holds one stake token and pays `cover(caller, arena,
amount)`:

- authorization is the admin or an allow-listed keeper (`set_keeper`);
- the arena's *cumulative* cover is capped by `per_arena_atomic`;
- the *UTC-day* cumulative cover across all arenas is capped by
  `per_day_atomic`;
- the reserve must actually hold the amount (`InsufficientBalance` otherwise —
  an under-funded reserve never creates an on-chain obligation).

Every state change emits an event (`INIT`, `DEPOSIT`, `COVER`, `CAPS_SET`,
`KEEPER`, `WITHDRAW`, admin transfers), so the event stream alone reconstructs
who covered which arena, for how much, and under which caps. The backend's
vault shortfall worker detects insolvency (#1637), computes a cover proposal
clamped by the same caps plus the reserve's funded balance, audit-logs it, and
operators execute it with the ops CLI's `vault cover` — a dry-run simulation
unless `--submit` is passed.

On the arena side, `top_up_settlement(caller, amount)` pulls the stake token
into the arena and records it in a cumulative settlement accumulator. `claim`
pays vault-delivered principal and yield plus exactly that accumulator, and
`get_settlement` includes it in `prize`, so the payout contract's cap rises
with the cover rather than rejecting the topped-up amount. Top-ups are refused
once the arena is `Settled`/`Cancelled` or the prize is claimed, and the
reserve's transfer plus the arena's `topup` event pair make every covered
shortfall auditable end to end.

## Security Review Notes

- The contracts do not currently form a single centralized permission layer; each contract carries its own admin state and must be reviewed independently.
- Upgrade authority is decentralized by contract, which reduces blast radius but increases operational coordination needs.
- The most important trust assumptions are:
  - admin keys are securely managed
  - frontend callers pass the correct contract IDs
  - token contract integrations use the expected Stellar asset contract
- Because some flows are still stubbed or partially implemented, reviewers should distinguish between:
  - current on-chain guarantees already present in code
  - intended future interactions described here for system understanding

### Settlement security (#1627, #1630, #1631)

- **Expiry griefing (#1627).** `expire_arena` opens only after
  `commit_deadline + EXPIRY_GRACE_SECONDS` (86,400 s). The commit deadline is
  also when reveals open and `resolve_round` becomes callable, so an earlier
  gate would let any account cancel the game before reveals or resolution. The
  grace period sits well above `HOST_GRACE_SECONDS`, so a keeper-initiated
  resolution cannot race a stranger's expiry.
- **Commitment binding (#1630).** The commitment is
  `SHA-256("IA_COMMIT_V1" || arena || round || player || choice || salt)`, where
  `arena` and `player` are the ScVal XDR of each address and `round` is `u32`
  big-endian. A hash copied from another player, arena, or round fails
  `reveal_choice` with `InvalidReveal`. The layout is shared with the frontend
  through `contract/test-vectors/commitment.json`.
  - *Migration:* the preimage changed, so a commitment made under the old
    layout cannot be revealed after upgrade. Upgrade only while no arena has an
    open commit phase, or accept that those players are eliminated as
    non-revealers for that round.
- **Fail-closed vault withdrawals (#1631).** Every settlement path (cancel,
  force-cancel, expiry, zero-survivor resolution, claim) pulls principal through
  one helper. `claim` pays exactly the balance delta the withdrawal delivered,
  and reverts with `VaultWithdrawFailed` if the vault refuses. A cancellation
  that cannot withdraw still completes, but sets `funds_in_vault`, which blocks
  `claim_refund` with `FundsInVault`. `retry_withdraw` is permissionless and
  idempotent, and clears the flag once the vault releases the principal.

## Implementation Status Note

This architecture document reflects the current repository structure as of the contracts present in `contract/`. Some described flows, especially staking and deeper payout orchestration, are target architecture and are not yet fully implemented on-chain.

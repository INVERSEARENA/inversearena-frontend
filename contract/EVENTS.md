# Contract Event Reference

Arena and factory events include a version marker (`v: u32`) in the
data payload. Consumers should check this field to detect schema changes
without requiring redeployment.

Current payload version: **1**

---

## Arena Contract

| Topic         | Emitting Function      | Data Fields                              |
|---------------|------------------------|------------------------------------------|
| `PAUSED`      | `pause()`              | `(v)`                                    |
| `UNPAUSED`    | `unpause()`            | `(v)`                                    |
| `UP_PROP`     | `propose_upgrade()`    | `(v, new_wasm_hash: BytesN<32>, execute_after: u64)` |
| `UP_EXEC`     | `execute_upgrade()`    | `(v, new_wasm_hash: BytesN<32>)`         |
| `UP_CANC`     | `cancel_upgrade()`     | `(v)`                                    |
| `R_START`     | `start_round()`        | `(round_number: u32, round_start_ledger: u32, round_deadline_ledger: u32, v)` |
| `R_TOUT`      | `timeout_round()`      | `(round_number: u32, total_submissions: u32, v)` |
| `RSLVD`       | `resolve_round()`      | `(round_number: u32, heads_count: u32, tails_count: u32, outcome: Symbol, eliminated_count: u32, survivor_count: u32, v)` |
| `WIN_SET`     | `set_winner()`         | `(player: Address, stake: i128, yield_comp: i128, v)` |
| `CLAIM`       | `claim()`              | `(winner: Address, prize: i128, v)`      |
| `frsh_pol`    | `set_oracle_freshness_policy()` (#1512) | `(admin: Address, max_age_secs: u64, warn_age_secs: u64)` |
| `oracle_freshness_observed` | `resolve_round()` (#1512) | `(round: u32, classification_code: u32, age_secs: u64)` — emitted on every attempt, success or rejection; `classification_code`: 0=Fresh, 1=Warning, 2=Stale, 3=Unavailable |
| `oracle_stale_rejected` | `resolve_round()` (#1512) | `(round: u32, age_secs: u64)` — emitted only when resolution is refused for staleness |
| `left`        | `leave_arena()` (#1580) | `(player_count: u32)` — topics `(left, player)` |
| `refunded`    | `leave_arena()`, `ban_player()` (#1580, #1581) | `(amount: i128)` — topics `(refunded, player)`; emitted alongside `left`/`ban` |
| `join_spon`   | `join_arena_for()` (#1715) | `(v, player_count: u32)` — topics `(arena, join_spon, payer, player)`; the payer is the refund destination and the player owns the seat/prizes |
| `limits`      | `configure_player_limits()` (#1640) | `(min_players: u32, max_players: u32)` — topics `(limits)`; emitted only on success. Calls fail with `ArenaAlreadyHasPlayers` (45) once `player_count > 0`, so the event never fires for a post-join change. |
| `topup`       | `top_up_settlement()` (#1901) | `(amount: i128, cumulative: i128, v)` — topics `(arena, topup, caller)`; the shortfall reserve (or an operator) funded the settlement pool, and `cumulative` is the arena's total accepted top-ups after this one |

> Note (#1512): several rows in this table (e.g. `fee_upd`, `vault_oracle_failed`)
> predate this table and were never added to it — pre-existing drift, not
> introduced here. `contract/arena/src/events.rs` is the source of truth.

## Factory Contract

| Topic         | Emitting Function      | Data Fields                              |
|---------------|------------------------|------------------------------------------|
| `WL_ADD`      | `add_to_whitelist()`   | `(v, host: Address)`                     |
| `WL_REM`      | `remove_from_whitelist()` | `(v, host: Address)`                  |
| `POOL_CRE`    | `create_pool()`        | `(pool_id: u32, host: Address, entry_fee: i128, arena: Address, min_players: u32, max_players: u32, round_duration: u64, metadata_hash: BytesN<32>)` — the metadata hash is appended by #1577 |
| `UP_PROP`     | `propose_upgrade()`    | `(v, new_wasm_hash: BytesN<32>, execute_after: u64)` |
| `UP_EXEC`     | `execute_upgrade()`    | `(v, new_wasm_hash: BytesN<32>)`         |
| `UP_CANC`     | `cancel_upgrade()`     | `(v)`                                    |
| `GPAUSE`      | `set_global_pause()` (#1583) | `(paused: bool, reason: Symbol)` — protocol-wide emergency pause set or cleared |
| `VLT_DEP` / `VLT_DIS` / `VLT_REA` | `deprecate_approved_vault()` / `disable_approved_vault()` / `reactivate_approved_vault()` (#1688) | `(vault: Address, effective_ledger: u32, reason: Symbol, revision: u32)` — the yield vault's lifecycle transition |
| `ORC_DEP` / `ORC_DIS` / `ORC_REA` | `deprecate_approved_oracle()` / `disable_approved_oracle()` / `reactivate_approved_oracle()` (#1688) | `(oracle: Address, effective_ledger: u32, reason: Symbol, revision: u32)` — the oracle's lifecycle transition |
| `TOK_DEP` / `TOK_DIS` / `TOK_REA` | `deprecate_supported_token()` / `disable_supported_token()` / `reactivate_supported_token()` (#1688) | `(token: Address, effective_ledger: u32, reason: Symbol, revision: u32)` — the stake token's lifecycle transition |

> Note (#1688): the lifecycle events carry the registry revision, which is
> bumped on every transition. A consumer that caches the lifecycle can
> invalidate its cache on the revision alone, without replaying events.

## Staking Contract

Topics use only the fixed symbol. All variable data (staker address, token
address, amounts) is in the data payload so indexers can filter on `STAKED` /
`UNSTAKED` alone without knowing the token address in advance.

| Topic      | Emitting Function | Data Fields                                              |
|------------|-------------------|----------------------------------------------------------|
| `STAKED`   | `stake()`         | `(staker: Address, token_contract: Address, amount: i128, minted_shares: i128)` |
| `UNSTAKED` | `unstake()`       | `(staker: Address, token_contract: Address, amount: i128, shares: i128)` |

> **Note:** Staking events intentionally omit the `v` version field for now
> because the staking contract does not define `EVENT_VERSION`. Add `v` as the
> last field and bump the schema version in a coordinated release if the payload
> schema changes.

## Fee Router Contract

| Topic      | Emitting Function         | Data Fields                                              |
|------------|---------------------------|----------------------------------------------------------|
| `INIT`     | `initialize()`            | `(admin: Address, staking_contract: Address, treasury: Address, staking_share_bps: u32)` |
| `FEE_IN`   | `receive_fees()`          | `(sender: Address, token: Address, amount: i128)` |
| `FEE_FLSH` | `flush()`                 | `(token: Address, total: i128, staking_amount: i128, reserve_amount: i128, jackpot_amount: i128, treasury_amount: i128)` — the router paid out its whole balance of `token` |
| `FEE_DEFR` | `flush()`, staking pool empty | `(token: Address, deferred_amount: i128)` — nothing moved; `deferred_amount` is the full balance still accrued in the router |

**Empty-pool policy (#1884).** When `token` is the staking contract's `token()`
and the pool has zero shares, `flush` returns `Ok`, commits `FEE_DEFR` and keeps
the whole balance, every other share included, accrued in the router. The first
`flush` after a staker deposits splits it and emits `FEE_FLSH`. Before #1884 the
call failed with `StakingPoolEmpty`, so `FEE_DEFR` never reached the ledger.

For indexers:

- Every successful `flush` emits exactly one of `FEE_FLSH` or `FEE_DEFR`. A
  successful transaction no longer implies that funds moved.
- `deferred_amount` is a snapshot, not a delta. `flush` is permissionless and may
  be repeated, so never sum `FEE_DEFR` amounts.
- Tokens other than the staking token are never deferred: `FEE_FLSH` carries
  `staking_amount = 0`, and the treasury receives
  `total - reserve_amount - jackpot_amount`.
- `sum(FEE_IN) - sum(FEE_FLSH.total)` per token is the balance still accrued.

## Idle Strategy Contract

| Topic  | Emitting Function | Data Fields |
|--------|-------------------|-------------|
| `INIT` | `initialize()` (#1882) | `(admin: Address, vault: Address, token: Address)` |

## Payout Contract

| Topic         | Emitting Function         | Data Fields                           |
|---------------|---------------------------|---------------------------------------|
| `PAYOUT`      | `distribute_winnings()`   | `(v, winner: Address, amount: i128, currency: Symbol)` |

## Oracle Contract (#1570)

Bounded, delayed rate updates. `rate_sch` / `par_sched` carry the scheduled
value plus its `effective_at`; `rate_appl` / `par_appl` fire when a due
schedule is persisted by the next admin write.

| Topic       | Emitting Function      | Data Fields                                      |
|-------------|------------------------|--------------------------------------------------|
| `rate_set`  | `set_yield_bps()`      | `(rate_bps: u32)` — applied immediately (delay 0) |
| `rate_sch`  | `set_yield_bps()`      | `(rate_bps: u32, effective_at: u64)` — scheduled |
| `rate_appl` | (settle on next write) | `(rate_bps: u32)` — due schedule applied        |
| `rate_obs`  | every application      | `(rate_bps: u32, observed_at: u64)` — freshness provenance (#1512); fires on immediate set, scheduled apply, and emergency zero |
| `maxd_set`  | `set_max_delta_bps()`  | `(max_delta_bps: u32)` — applied immediately     |
| `dly_set`   | `set_activation_delay()` | `(delay_secs: u64)` — applied immediately       |
| `max_set`   | `set_max_rate()`       | `(max_rate_bps: u32)` — applied immediately      |
| `par_sched` | `set_max_delta_bps()` / `set_activation_delay()` / `set_max_rate()` | `((which: Symbol, value, effective_at: u64))` with `which` in `max_delta` / `delay` / `max_rate` |
| `par_appl`  | (settle on next write) | `(params_effective_at: u64)` — due params applied |
| `zeroed`    | `set_rate_to_zero()`   | `(0u32)` — emergency zero                        |
| `adm_chg`   | `accept_admin()`       | `(old_admin: Address, new_admin: Address)`       |

### Reporter set (#1578)

Median aggregation over an admin-managed reporter set. `sub_ok` fires on
every accepted submission; when a submission brings the fresh count to
quorum the median is finalized: `out_rej` fires once per outlier dropped
(beyond `max_deviation_bps` from the pre-filter median), then `med_set`
and the usual `rate_obs` record the applied value. A finalized median
supersedes any pending scheduled admin rate.

| Topic       | Emitting Function      | Data Fields                                      |
|-------------|------------------------|--------------------------------------------------|
| `rep_add`   | `add_reporter()`       | `(reporter: Address, reporter_count: u32)`       |
| `rep_rem`   | `remove_reporter()`    | `(reporter: Address, reporter_count: u32)`       |
| `quorum`    | `set_quorum()`         | `(quorum: u32)`                                  |
| `mage_set`  | `set_max_age_secs()`   | `(max_age_secs: u64)`                            |
| `mdev_set`  | `set_max_deviation_bps()` | `(max_deviation_bps: u32)`                     |
| `sub_ok`    | `submit_rate()`        | `(reporter: Address, rate_bps: u32, submitted_at: u64)` |
| `out_rej`   | median finalization    | `(reporter: Address, rate_bps: u32, median_bps: u32)` — outlier dropped |
| `med_set`   | median finalization    | `(median_bps: u32, report_count: u32, quorum: u32)` |

---

## Versioning Policy

- The `v` field is included in every arena/factory event payload.
- When fields are added, removed, or reordered the version is bumped.
- Consumers should fall back gracefully on unknown versions.

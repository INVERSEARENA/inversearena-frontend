# rwa-adapter contract API

Source: `contract/rwa-adapter/src`

## `contract/rwa-adapter/src/events.rs`

### pub fn `initialized` — line 24

Emitted when the adapter is initialized.

```text
topic[0] = "rwa"
topic[1] = "init"
data     = (v=1, admin: Address, stake_token: Address, oracle: Address)
```

### pub fn `deposited` — line 42

Emitted when funds are deposited into the adapter.

```text
topic[0] = "rwa"
topic[1] = "deposit"
topic[2] = depositor address  (indexed)
data     = (v=1, amount: i128)
```

Previously the amount was in topics (making it unindexable and bloating
the topic array).  Moved to data per normalization convention (#1607).

### pub fn `withdrawn` — line 57

Emitted when funds are withdrawn from the adapter.

```text
topic[0] = "rwa"
topic[1] = "withdraw"
topic[2] = recipient address  (indexed)
data     = (v=1, amount: i128)
```

### pub fn `yield_harvested` — line 71

Emitted when yield is harvested and distributed.

```text
topic[0] = "rwa"
topic[1] = "yield"
data     = (v=1, yield_amount: i128, new_index: i128)
```

### pub fn `admin_changed` — line 79

Emitted when the admin transfers admin rights.

### pub fn `strategy_added` — line 87

Emitted when a strategy is registered (#1848).

### pub fn `strategy_removed` — line 95

Emitted when an empty strategy is removed (#1848).

### pub fn `rebalanced` — line 103

Emitted when assets move from one strategy to another (#1848).

### pub fn `upgraded` — line 111

Emitted when the WASM is upgraded.

## `contract/rwa-adapter/src/lib.rs`

### pub fn `withdraw` — line 195

Withdraw `amount` tokens from `from`'s position, leaving the remainder
(including any accrued yield) in place.

The arena uses this to refund a single player's entry fee out of the
pooled arena position without unwinding the whole position (#1580,
#1581). Yield accrued on the withdrawn principal is forfeited to the
remaining pool: the number of principal shares burned is rounded up so
the caller can never receive more value than the shares removed.

The payout is capped by the vault's actual token balance, exactly like
`withdraw_all`; a shortfall is surfaced with the `short` event and the
returned value is what was actually paid.

### pub fn `config` — line 323

Return the stake token and oracle this vault was initialised with
(#1634).

The factory reads this when a vault is approved and again on every
`create_pool`, rejecting an arena whose `stake_token` or
`oracle_contract` differs from the vault's.

#### Errors
- `RwaError::NotInitialized` if `initialize` has not been called.

### pub fn `get_total_deposited` — line 369

Net assets owed to depositors. With strategies registered this is the
sum of `strategy.total_assets()`; otherwise it is the legacy counter.

### pub fn `set_factory` — line 379

Factory whose `is_approved_vault` gates `add_strategy` (#1848).

### pub fn `add_strategy` — line 390

Register `strategy` with an allocation cap. `cap_bps` is a fraction of
total strategy assets (`10_000` = 100%). The address must be an
approved vault on the factory set by `set_factory`, and must not report a
vault or token other than this adapter's.

### pub fn `remove_strategy` — line 423

Remove a strategy that reports zero assets.

### pub fn `rebalance` — line 450

Move `amount` of the stake token from one strategy to another.
The destination must still be inside its cap afterwards.

Both legs are measured by the adapter's token balance (#1888). If
`from` pays more than `amount`, all of it moves. A destination that
reports more assets than it can have is refused; a source that does is
not, so it can be emptied.

### pub fn `sync` — line 497

Checkpoint the index using the previous rate, then begin applying the
oracle's current rate from this ledger onward.

With strategies registered, also check their reported assets and
accept their yield, at most once per `YIELD_PERIOD_SECS` (#1888).

### pub fn `propose_admin` — line 507

Propose a new admin. The current admin must authorize the proposal.
The proposed admin must call `accept_admin` to complete the transfer.

### pub fn `accept_admin` — line 516

Accept a pending admin transfer. Only the proposed admin may call this.

## `contract/rwa-adapter/src/oracle.rs`

### pub trait `OracleScheduleInterface` — line 28

Schedule-reading client for keepers and frontends (#1570).
Kept separate from [`OracleInterface`] so existing callers and mocks
that only implement `get_current_yield_bps` keep compiling.

### pub fn `fetch_yield_bps` — line 38

Read the currently effective yield rate in bps.

The oracle bounds each update by `max_delta_bps` and activates it after
`activation_delay` (#1570); `get_current_yield_bps` already returns the
effective rate, so vault math needs no schedule tracking. Returns `0`
when the oracle is unreachable — liveness over precision.

### pub fn `fetch_rate_schedule` — line 51

Fetch the oracle's full rate schedule (#1570).

Returns `None` when the oracle is unreachable or is an older deployment
without `get_rate_schedule`. Keepers and frontends use this to surface
pending rates, activation times, and bounds before they take effect.

## `contract/rwa-adapter/src/storage.rs`

### pub fn `strategy_book` — line 205

`None` for a strategy registered before books were kept.

## `contract/rwa-adapter/src/strategy_tests.rs`

### pub fn `set` — line 149

`short`: kept back from each withdrawal (negative pays extra).
`inflate`: added to `total_assets`. `refuse`: not taken of a deposit.

## `contract/rwa-adapter/src/strategy.rs`

### pub trait `Strategy` — line 38

Client for a yield source. `IdleStrategy` is the reference implementation.

### pub trait `StrategyBinding` — line 47

Binding views of strategies that fix their vault and token at
initialization (#1882).

### pub trait `ApprovedVault` — line 54

Same method the factory exposes as `is_approved_vault`.

### pub fn `yield_allowance` — line 69

How far above its book each strategy may currently report.

### pub fn `checked_assets` — line 87

Like `credited_assets`, but a report above the ceiling is an error.

### pub fn `sync` — line 107

Check every strategy's report and, once per period, accept the yield in
it. A loss leaves the book alone, so a strategy can recover up to what it
was given without counting as yield.

### pub fn `push_to` — line 129

Hand `amount` to a strategy and confirm it took exactly that.

### pub fn `pull_from` — line 146

Ask a strategy for `amount` and return what actually arrived, which is
never less. A strategy may round its payment up; the caller accounts for
the extra. `None` means the strategy reverted and nothing moved.

### pub fn `reject_transfer_fees` — line 184

Reject a stake token that takes a fee on transfer: every balance delta
above would then be short.

The test needs some tokens to move: a transfer from the adapter to itself,
or a round trip from the admin. If neither holds any, it is left to the
first deposit, which measures what arrives in the same way.

### pub fn `require_binding` — line 405

Reject a strategy bound to another vault or holding another token. Comparing
token addresses also rules out a decimals mismatch. The views are optional
in the strategy interface, so a strategy without them is not rejected.

# fee-router contract API

Source: `contract/fee-router/src`

## `contract/fee-router/src/lib.rs`

### pub trait `StakingInterface` — line 41

Minimal interface for the staking contract we call into.

Kept as a local stub (not `use staking::StakingContractClient`) for the
same reason `factory` avoids importing `arena` as a non-dev dependency:
doing so would link both `#[contractimpl]` blocks into a single binary and
produce duplicate exported symbols at link time.

### fn `distribute_rewards` — line 46

Distribute `amount` tokens as staking rewards.

The caller must authorise the call and must have approved the staking
contract to pull `amount` from their token balance before calling this.

### fn `total_shares` — line 49

Returns the current total shares outstanding in the staking pool.

### fn `token` — line 52

Returns the token staked in, and distributed by, the staking contract.

### pub fn `initialize` — line 72

Initialise the fee router.

* `admin`            — address allowed to change governance parameters.
* `staking_contract` — address of the staking contract to route into.
* `treasury`         — address that receives the non-staking share.
* `staking_share_bps`— initial split in basis points (0–10 000).

### pub fn `version` — line 101

Return the contract ABI version.

### pub fn `storage_version` — line 106

Return the version of the storage layout this instance's data is in.

### pub fn `migrate` — line 115

Migrate storage to the layout this code expects (admin only,
idempotent). Returns the resulting storage version.

Until it has run after a layout-changing upgrade, `receive_fees`,
`flush` and further upgrades return `MigrationPending`.

### pub fn `propose_upgrade` — line 131

Propose an upgrade to `new_wasm_hash` (admin only).

Nothing is applied until `upgrade` is called with the same hash at
least `UPGRADE_TIMELOCK_SECS` later. A new proposal replaces the
previous one and restarts the timelock. Works while paused, so an
emergency pause can be followed by a timelocked recovery upgrade.

### pub fn `upgrade` — line 156

Apply the proposed upgrade once its timelock has elapsed (admin only).

`new_wasm_hash` must be the proposed hash, so the admin signs for the
exact code being installed. Only the code changes: every storage entry,
including the per-token accumulated balances, is left as it was.

### pub fn `cancel_upgrade` — line 176

Cancel a pending upgrade (admin only).

### pub fn `pause` — line 188

Block `receive_fees` and `flush` (admin only). Accumulated balances
stay in the router and can be flushed after `unpause`.

### pub fn `unpause` — line 196

Resume `receive_fees` and `flush` (admin only).

### pub fn `receive_fees` — line 217

Receive arena platform fees into the router.

Callable by anyone (typically the arena settlement path).  The caller
must have approved the fee router to pull `amount` of `token` from
their address before invoking this.

Fees accumulate per-token until `flush` is called.

While the router is paused this returns `Paused` before any token
moves. The fees stay with `sender`, whose transaction can be retried
after `unpause`, so a pause never takes in tokens it does not account
for.

### pub fn `flush` — line 271

Flush accumulated fees for `token`.

Callable by anyone, unless the router is paused (`Paused`).

##### Split logic

1. If the accumulated balance is below `MIN_FLUSH_AMOUNT`, the call
   fails with `BelowMinFlushAmount` and the balance is preserved.
2. Only the *staking token* (`token()` of the currently registered
   staking contract) is split with stakers. The stakers' share of any
   other fee token goes to the treasury instead.
3. If the staking pool holds zero shares, nothing moves: the full
   balance stays accrued in the router, `FEE_DEFR` is emitted and the
   call succeeds. A later `flush` splits the whole balance once a staker
   has deposited. The other shares are held back too, because paying them
   early would re-split the stakers' share on every repeated call.
4. The reserve and jackpot shares (#1901, #1903) apply to every token;
   the treasury receives whatever the other shares leave.

With `staking_share_bps == 0` the staking contract is not called, so a broken staking contract can never
trap fees that stakers have no claim to.

##### Events

Exactly one per successful call:
* `FEE_FLSH` — `(token, total, staking_amount, reserve_amount,
  jackpot_amount, treasury_amount)`
* `FEE_DEFR` — `(token, deferred_amount)`, staking pool empty

### pub fn `propose_staking_share` — line 433

Propose a new `staking_share_bps` value.

Takes effect only after `commit_staking_share` is called, which can
happen no earlier than `STAKING_SHARE_TIMELOCK_SECS` seconds later.

### pub fn `commit_staking_share` — line 458

Commit the pending `staking_share_bps` change after the timelock.

Callable by anyone once the timelock has elapsed.

### pub fn `cancel_staking_share` — line 475

Cancel a pending staking-share change (admin only).

### pub fn `set_treasury` — line 487

Update the treasury address (admin only).

### pub fn `set_staking_contract` — line 496

Update the staking contract address (admin only).

### pub fn `set_reserve` — line 513

Register the shortfall-reserve contract (admin only, #1901).

Address changes take effect immediately — they only ever move where an
already-governed slice is delivered, never how large the slice is.

### pub fn `set_jackpot` — line 525

Register the on-chain jackpot funding destination (admin only, #1903).

### pub fn `propose_destination_share` — line 540

Propose a new fee share for a split destination (admin only).

The change takes effect only after `commit_destination_share`, once the
destination's timelock has elapsed, mirroring the staking-share path.

### pub fn `commit_destination_share` — line 584

Commit a pending destination share change after its timelock.

Callable by anyone once the timelock has elapsed. Re-checks the whole
split against `InvalidSplitBps` so no combination of individually valid
proposals can route more than 100% of a flush.

### pub fn `cancel_destination_share` — line 638

Cancel a pending destination share change (admin only).

### pub fn `propose_admin` — line 657

Propose a new admin (admin only).  The proposed address must call
`accept_admin` to complete the transfer.

### pub fn `accept_admin` — line 666

Accept an admin transfer (proposed address only).

## `contract/fee-router/src/storage.rs`

### pub fn `load_storage_version` — line 68

Routers deployed before the version was recorded are in layout 1.

### pub fn `migrate` — line 92

No layout change needs data rewritten yet, so this only records the
version. `_max_steps` is part of the shared `migrate` interface.

### pub fn `save_destination` — line 253

Destination plumbing shared by both contracts: address, share bps and
the pending timelocked share change. Absent optional values decode to
"not configured / zero share", so a pre-upgrade storage layout keeps
reading as zero slices instead of failing.

## `contract/fee-router/src/tests.rs`

### pub fn `distribute_rewards` — line 58

Mimics the real staking contract: pulls `amount` tokens from
`caller` with a plain `transfer`, exactly as
`staking::distribute_rewards` does (not `transfer_from`).

# reserve contract API

Source: `contract/reserve/src`

## `contract/reserve/src/lib.rs`

### pub fn `initialize` — line 45

Initialise the reserve.

* `admin`              — governance address; may call `cover`, change
                         caps and manage the keeper allow-list.
* `token`              — the stake token whose shortfalls this reserve
                         covers. Fees must be routed in the same token.
* `per_arena_cap_atomic`/`per_day_cap_atomic` — initial cover caps.

### pub fn `version` — line 77

Return the contract ABI version.

### pub fn `deposit` — line 88

Deposit reserve funding.

Callable by anyone (typically the fee router's treasury sweep or a
treasury top-up). The caller must have approved the reserve to pull
`amount` of the configured token, mirroring the fee router's ingestion.

### pub fn `cover` — line 125

Top up one arena's settlement pool from the reserve.

Callable by governance (the admin) or an allow-listed keeper — the
backend's vault shortfall worker proposes the amount; ops executes it.
Guards, in order:

1. authorization (admin or keeper);
2. `amount > 0`;
3. the arena's cumulative cover stays within its per-arena cap;
4. the current UTC day's cumulative cover stays within the per-day cap;
5. the reserve actually holds `amount`.

Effects are persisted before the token transfer
(checks-effects-interactions), and a `COVER` event is emitted so every
payout is auditable against the shortfall that motivated it.

### pub fn `set_caps` — line 191

Set the cover caps (admin only). Both must be non-negative and within
`MAX_CAP_ATOMIC`; lowering them never affects covers already paid.

### pub fn `set_keeper` — line 213

Allow or disallow a keeper (admin only).

### pub fn `withdraw` — line 226

Withdraw excess funds (admin only).

Governance escape hatch for retiring or rebalancing the reserve. It is
capped by nothing but admin authorization because the reserve's caps
exist to bound *automated* covers, not governance itself.

### pub fn `propose_admin` — line 245

Propose a new admin (admin only); the nominee must call `accept_admin`.

### pub fn `accept_admin` — line 254

Accept a pending admin transfer (nominee only).

### pub fn `balance` — line 281

Tracked reserve balance, mirrored against the token balance for audits.

### pub fn `covered_today` — line 292

Cumulative cover for the UTC day containing the current ledger timestamp.

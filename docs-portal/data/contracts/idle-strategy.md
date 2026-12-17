# idle-strategy contract API

Source: `contract/idle-strategy/src`

## `contract/idle-strategy/src/lib.rs`

### pub fn `__constructor` — line 58

Runs in the deployment transaction: records the only address that may
call `initialize`.

### pub fn `initialize` — line 64

Bind the strategy to its vault and token. Callable once, by the admin
recorded at deployment.

### pub fn `deposit` — line 88

Pull `amount` from `from`, which must be the bound vault.

### pub fn `withdraw` — line 106

Send `amount` to `to`. Only the bound vault may authorize this.

### pub fn `total_assets` — line 121

Balance of the stake token held here.

### pub fn `vault` — line 127

The only address that may deposit and withdraw.

### pub fn `token` — line 132

The stake token this strategy holds.

### pub fn `admin` — line 137

The admin recorded at deployment. It has no power after `initialize`.

### pub fn `version` — line 142

Return the contract ABI version.

### pub fn `storage_version` — line 147

Return the storage layout version, or 0 before `initialize`.

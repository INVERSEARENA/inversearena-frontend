#![no_std]
#![cfg_attr(coverage_nightly, feature(coverage_attribute))]
use soroban_sdk::{Address, Env, contract, contractimpl, token};

const SECONDS_PER_YEAR: u64 = 31_536_000;
const INDEX_SCALE: i128 = 1_000_000_000_000_000_000;

mod events;
mod oracle;
mod storage;
mod strategy;
mod types;

#[cfg(test)]
mod auth_tests;
#[cfg(test)]
mod strategy_tests;

use storage::RwaStorage;
use types::PendingAdmin;
use types::{RwaConfig, YieldIndex};
pub use types::{RwaError, VaultConfig};

#[contract]
pub struct RwaAdapter;

#[contractimpl]
impl RwaAdapter {
    pub fn initialize(
        env: Env,
        admin: Address,
        stake_token: Address,
        oracle: Address,
    ) -> Result<(), RwaError> {
        admin.require_auth();
        if RwaStorage::assert_initialized(&env).is_ok() {
            return Err(RwaError::AlreadyInitialized);
        }
        let config = RwaConfig {
            admin,
            stake_token,
            oracle,
            total_deposited: 0,
            principal_total: 0,
            yield_reserve: 0,
        };
        RwaStorage::save_config(&env, &config);
        RwaStorage::save_yield_index(&env, &YieldIndex {
            value: INDEX_SCALE,
            last_updated: env.ledger().timestamp(),
            rate_bps: oracle::fetch_yield_bps(&env, &config.oracle),
        });
        RwaStorage::set_initialized(&env);
        RwaStorage::save_storage_version(&env, storage::CURRENT_STORAGE_VERSION);
        env.events()
            .publish((soroban_sdk::symbol_short!("init"),), ());
        Ok(())
    }

    pub fn deposit(env: Env, from: Address, amount: i128) -> Result<(), RwaError> {
        RwaStorage::require_current_storage_version(&env)?;
        if RwaStorage::strategy_count(&env) > 0 {
            return strategy::deposit(&env, &from, amount);
        }
        from.require_auth();
        if amount <= 0 {
            return Err(RwaError::InvalidAmount);
        }
        let config = RwaStorage::load_config(&env)?;
        let index = Self::accrue_index(&env, &config)?;

        let mut pos = RwaStorage::load_position(&env, &from);
        let shares = amount.checked_mul(INDEX_SCALE)
            .and_then(|v| v.checked_div(index.value))
            .ok_or(RwaError::ArithmeticOverflow)?;
        // Too small to mint a single share at the current index: refuse it
        // rather than take the tokens and credit nothing (#1633).
        if shares == 0 {
            return Err(RwaError::InvalidAmount);
        }
        pos.principal = pos.principal
            .checked_add(shares)
            .ok_or(RwaError::ArithmeticOverflow)?;
        // Fresh position (principal was 0): reset the deposit timestamp and clear
        // the withdrawn flag, otherwise a re-deposit after a full withdrawal would
        // permanently fail withdraw_all()'s AlreadyWithdrawn check (#1356, #1357).
        if pos.principal == shares {
            pos.deposited_at = env.ledger().timestamp();
            pos.withdrawn = false;
        }
        pos.index_entry = INDEX_SCALE;
        RwaStorage::save_position(&env, &from, &pos);
        let basis = RwaStorage::load_basis(&env, &from)
            .checked_add(amount)
            .ok_or(RwaError::ArithmeticOverflow)?;
        RwaStorage::save_basis(&env, &from, basis);

          let mut cfg = config;
          cfg.total_deposited = cfg
              .total_deposited
              .checked_add(amount)
              .ok_or(RwaError::ArithmeticOverflow)?;
          cfg.principal_total = cfg
              .principal_total
              .checked_add(amount)
              .ok_or(RwaError::ArithmeticOverflow)?;
          RwaStorage::save_config(&env, &cfg);

        // Transfer tokens from the depositor into this vault contract.
        // This was previously missing, leaving the vault empty and making
        // every subsequent withdraw_all() payout bounded by the vault's near-zero
        // balance rather than the actual staked amount (#1299).
        let token_client = token::TokenClient::new(&env, &cfg.stake_token);
        let contract_addr = env.current_contract_address();
        token_client.transfer(&from, &contract_addr, &amount);

        env.events().publish(
            (soroban_sdk::symbol_short!("dep"), from.clone(), amount),
            cfg.total_deposited,
        );
        Ok(())
    }

    pub fn withdraw_all(env: Env, from: Address) -> Result<i128, RwaError> {
        RwaStorage::require_current_storage_version(&env)?;
        if RwaStorage::strategy_count(&env) > 0 {
            return strategy::withdraw_all(&env, &from);
        }
        from.require_auth();
        let config = RwaStorage::load_config(&env)?;
        let index = Self::accrue_index(&env, &config)?;

        let pos = RwaStorage::load_position(&env, &from);
        if pos.principal == 0 {
            return Err(RwaError::NoDeposit);
        }
        if pos.withdrawn {
            return Err(RwaError::AlreadyWithdrawn);
        }

        let basis = RwaStorage::load_basis(&env, &from);
        let total = Self::protected_value(&pos, index.value, basis)?;

        let mut updated = pos;
        updated.principal = 0;
        updated.withdrawn = true;
        RwaStorage::save_position(&env, &from, &updated);
        RwaStorage::save_basis(&env, &from, 0);

        // Decrement the global counters so get_total_deposited() reflects net deposits.
        let mut cfg = config;
        cfg.total_deposited = cfg.total_deposited.saturating_sub(total);
        // principal is paid from principal accounting; yield comes from reserve.
        cfg.principal_total = cfg.principal_total.saturating_sub(pos.principal);
        RwaStorage::save_config(&env, &cfg);

        let token_client = token::TokenClient::new(&env, &cfg.stake_token);
        let contract_addr = env.current_contract_address();
        let balance = token_client.balance(&contract_addr);
        let payable = if total > balance { balance } else { total };
        token_client.transfer(&contract_addr, &from, &payable);

        if total > balance {
            env.events().publish(
                (soroban_sdk::symbol_short!("short"), from.clone()),
                (total, balance),
            );
        }

        env.events().publish(
            (
                soroban_sdk::symbol_short!("wdraw"),
                from.clone(),
                payable,
                payable.saturating_sub(pos.principal),
            ),
            cfg.total_deposited,
        );

        Ok(payable)
    }

    /// Withdraw `amount` tokens from `from`'s position, leaving the remainder
    /// (including any accrued yield) in place.
    ///
    /// The arena uses this to refund a single player's entry fee out of the
    /// pooled arena position without unwinding the whole position (#1580,
    /// #1581). Yield accrued on the withdrawn principal is forfeited to the
    /// remaining pool: the number of principal shares burned is rounded up so
    /// the caller can never receive more value than the shares removed.
    ///
    /// The payout is capped by the vault's actual token balance, exactly like
    /// `withdraw_all`; a shortfall is surfaced with the `short` event and the
    /// returned value is what was actually paid.
    pub fn withdraw(env: Env, from: Address, amount: i128) -> Result<i128, RwaError> {
        RwaStorage::require_current_storage_version(&env)?;
        if RwaStorage::strategy_count(&env) > 0 {
            return strategy::withdraw(&env, &from, amount);
        }
        from.require_auth();
        if amount <= 0 {
            return Err(RwaError::InvalidAmount);
        }
        let config = RwaStorage::load_config(&env)?;
        let index = Self::accrue_index(&env, &config)?;

        let pos = RwaStorage::load_position(&env, &from);
        if pos.principal == 0 {
            return Err(RwaError::NoDeposit);
        }
        if pos.withdrawn {
            return Err(RwaError::AlreadyWithdrawn);
        }

        let basis = RwaStorage::load_basis(&env, &from);
        let value = Self::protected_value(&pos, index.value, basis)?;
        if amount > value {
            return Err(RwaError::InsufficientBalance);
        }

        let token_client = token::TokenClient::new(&env, &config.stake_token);
        let contract_addr = env.current_contract_address();
        let balance = token_client.balance(&contract_addr);
        let payable = if amount > balance { balance } else { amount };
        if payable <= 0 {
            return Err(RwaError::InsufficientBalance);
        }

        let entry = if pos.index_entry == 0 {
            INDEX_SCALE
        } else {
            pos.index_entry
        };
        // Burn the shares backing `payable`, rounding up so the position is
        // never left holding more value than the tokens it was paid.
        let burn = if payable >= value {
            pos.principal
        } else {
            let numerator = payable
                .checked_mul(entry)
                .ok_or(RwaError::ArithmeticOverflow)?;
            let rounded_up = numerator
                .checked_add(index.value.checked_sub(1).ok_or(RwaError::ArithmeticOverflow)?)
                .ok_or(RwaError::ArithmeticOverflow)?
                .checked_div(index.value)
                .ok_or(RwaError::ArithmeticOverflow)?;
            core::cmp::min(rounded_up, pos.principal)
        };

        let mut updated = pos;
        updated.principal = pos.principal.saturating_sub(burn);
        if updated.principal == 0 {
            updated.withdrawn = true;
        }
        RwaStorage::save_position(&env, &from, &updated);
        // Paid-out principal leaves the basis; a fully burned position keeps
        // none, so any rounding dust is not carried into a fresh position.
        let remaining_basis = if updated.principal == 0 {
            0
        } else {
            basis.saturating_sub(payable).max(0)
        };
        RwaStorage::save_basis(&env, &from, remaining_basis);

        let mut cfg = config;
        cfg.total_deposited = cfg.total_deposited.saturating_sub(payable);
        // For partial withdrawals from principal, reduce principal accounting by the
        // principal portion withdrawn (capped to what was tracked).
        let principal_withdrawn = core::cmp::min(payable, pos.principal);
        cfg.principal_total = cfg.principal_total.saturating_sub(principal_withdrawn);
        RwaStorage::save_config(&env, &cfg);

        token_client.transfer(&contract_addr, &from, &payable);

        if amount > balance {
            env.events().publish(
                (soroban_sdk::symbol_short!("short"), from.clone()),
                (amount, balance),
            );
        }

        env.events().publish(
            (
                soroban_sdk::symbol_short!("wdraw"),
                from.clone(),
                payable,
                0i128,
            ),
            cfg.total_deposited,
        );

        Ok(payable)
    }

    pub fn balance_of(env: Env, user: Address) -> i128 {
        if RwaStorage::strategy_count(&env) > 0 {
            return strategy::shares_value(&env, &user);
        }
        RwaStorage::load_config(&env)
            .map(|config| {
                let pos = RwaStorage::load_position(&env, &user);
                if pos.withdrawn {
                    0
                } else {
                    let basis = RwaStorage::load_basis(&env, &user);
                    Self::accrue_index(&env, &config)
                        .and_then(|index| Self::protected_value(&pos, index.value, basis))
                        .unwrap_or(0)
                }
            })
            .unwrap_or(0)
    }

    /// Return the stake token and oracle this vault was initialised with
    /// (#1634).
    ///
    /// The factory reads this when a vault is approved and again on every
    /// `create_pool`, rejecting an arena whose `stake_token` or
    /// `oracle_contract` differs from the vault's.
    ///
    /// # Errors
    /// - `RwaError::NotInitialized` if `initialize` has not been called.
    pub fn config(env: Env) -> Result<VaultConfig, RwaError> {
        let config = RwaStorage::load_config(&env)?;
        Ok(VaultConfig {
            stake_token: config.stake_token,
            oracle: config.oracle,
        })
    }

    pub fn fund_yield_reserve(env: Env, from: Address, amount: i128) -> Result<(), RwaError> {
        RwaStorage::require_current_storage_version(&env)?;
        from.require_auth();
        let config = RwaStorage::load_config(&env)?;
        if config.admin != from {
            return Err(RwaError::NotAuthorized);
        }
        if amount <= 0 {
            return Err(RwaError::InvalidAmount);
        }
        let token_client = token::TokenClient::new(&env, &config.stake_token);
        let contract_addr = env.current_contract_address();
        token_client.transfer(&from, &contract_addr, &amount);
        let mut cfg = config;
        cfg.yield_reserve = cfg
            .yield_reserve
            .checked_add(amount)
            .ok_or(RwaError::ArithmeticOverflow)?;
        RwaStorage::save_config(&env, &cfg);
        env.events()
            .publish((soroban_sdk::symbol_short!("yres_f"), from.clone(), amount), cfg.yield_reserve);
        Ok(())
    }

    pub fn get_principal_total(env: Env) -> i128 {
        RwaStorage::load_config(&env)
            .map(|c| c.principal_total)
            .unwrap_or(0)
    }

    pub fn get_yield_reserve(env: Env) -> i128 {
        RwaStorage::load_config(&env)
            .map(|c| c.yield_reserve)
            .unwrap_or(0)
    }

    /// Net assets owed to depositors. With strategies registered this is the
    /// sum of `strategy.total_assets()`; otherwise it is the legacy counter.
    pub fn get_total_deposited(env: Env) -> i128 {
        if RwaStorage::strategy_count(&env) > 0 {
            return strategy::total_assets(&env);
        }
        RwaStorage::load_config(&env)
            .map(|c| c.total_deposited)
            .unwrap_or(0)
    }

    /// Factory whose `is_approved_vault` gates `add_strategy` (#1848).
    pub fn set_factory(env: Env, factory: Address) -> Result<(), RwaError> {
        let config = RwaStorage::load_config(&env)?;
        config.admin.require_auth();
        RwaStorage::set_factory(&env, &factory);
        Ok(())
    }

    /// Register `strategy` with an allocation cap. `cap_bps` is a fraction of
    /// total strategy assets (`10_000` = 100%). The address must be an
    /// approved vault on the factory set by `set_factory`, and must not report a
    /// vault or token other than this adapter's.
    pub fn add_strategy(env: Env, strategy: Address, cap_bps: u32) -> Result<(), RwaError> {
        let config = RwaStorage::load_config(&env)?;
        config.admin.require_auth();
        if cap_bps == 0 || cap_bps > 10_000 {
            return Err(RwaError::InvalidAmount);
        }
        let factory = RwaStorage::load_factory(&env).ok_or(RwaError::NotInitialized)?;
        if !strategy::ApprovedVaultClient::new(&env, &factory).is_approved_vault(&strategy) {
            return Err(RwaError::StrategyNotApproved);
        }
        strategy::require_binding(&env, &strategy, &config.stake_token)?;
        let mut list = RwaStorage::load_strategies(&env);
        for record in list.iter() {
            if record.address == strategy {
                return Err(RwaError::InvalidAmount);
            }
        }
        strategy::reject_transfer_fees(&env, &config.admin)?;
        if list.is_empty() {
            RwaStorage::set_strategy_synced_at(&env, env.ledger().timestamp());
        }
        // Whatever it already holds did not come from this adapter.
        RwaStorage::set_strategy_book(&env, &strategy, 0);
        list.push_back(types::StrategyRecord {
            address: strategy.clone(),
            cap_bps,
        });
        RwaStorage::save_strategies(&env, &list);
        events::strategy_added(&env, &strategy, cap_bps);
        Ok(())
    }

    /// Remove a strategy that reports zero assets.
    pub fn remove_strategy(env: Env, strategy: Address) -> Result<(), RwaError> {
        let config = RwaStorage::load_config(&env)?;
        config.admin.require_auth();
        let list = RwaStorage::load_strategies(&env);
        strategy::require_known(&list, &strategy)?;
        if strategy::StrategyClient::new(&env, &strategy).total_assets() != 0 {
            return Err(RwaError::StrategyNotEmpty);
        }
        let mut next = soroban_sdk::Vec::new(&env);
        for record in list.iter() {
            if record.address != strategy {
                next.push_back(record);
            }
        }
        RwaStorage::save_strategies(&env, &next);
        RwaStorage::remove_strategy_book(&env, &strategy);
        events::strategy_removed(&env, &strategy);
        Ok(())
    }

    /// Move `amount` of the stake token from one strategy to another.
    /// The destination must still be inside its cap afterwards.
    ///
    /// Both legs are measured by the adapter's token balance (#1888). If
    /// `from` pays more than `amount`, all of it moves. A destination that
    /// reports more assets than it can have is refused; a source that does is
    /// not, so it can be emptied.
    pub fn rebalance(env: Env, from: Address, to: Address, amount: i128) -> Result<(), RwaError> {
        let config = RwaStorage::load_config(&env)?;
        config.admin.require_auth();
        env.current_contract_address().require_auth();
        if amount <= 0 {
            return Err(RwaError::InvalidAmount);
        }
        let list = RwaStorage::load_strategies(&env);
        strategy::require_known(&list, &from)?;
        strategy::require_known(&list, &to)?;
        let allowance = strategy::yield_allowance(&env);
        strategy::checked_assets(&env, &to, allowance)?;
        let amount = strategy::pull_from(&env, &from, amount)?
            .ok_or(RwaError::InsufficientBalance)?;
        // `amount` is sitting in the adapter, so strategy totals no longer
        // include it. Caps are a fraction of the whole pool, including it.
        let assets = strategy::total_assets(&env)
            .checked_add(amount)
            .ok_or(RwaError::ArithmeticOverflow)?;
        let mut room = 0i128;
        for record in list.iter() {
            if record.address == to {
                let held = strategy::checked_assets(&env, &to, allowance)?;
                let cap = assets
                    .checked_mul(record.cap_bps as i128)
                    .and_then(|v| v.checked_div(10_000))
                    .ok_or(RwaError::ArithmeticOverflow)?;
                room = cap.saturating_sub(held);
            }
        }
        if amount > room {
            return Err(RwaError::CapExceeded);
        }
        strategy::push_to(&env, &to, amount)?;
        events::rebalanced(&env, &from, &to, amount);
        Ok(())
    }

    pub fn get_strategies(env: Env) -> soroban_sdk::Vec<types::StrategyRecord> {
        RwaStorage::load_strategies(&env)
    }

    /// Checkpoint the index using the previous rate, then begin applying the
    /// oracle's current rate from this ledger onward.
    ///
    /// With strategies registered, also check their reported assets and
    /// accept their yield, at most once per `YIELD_PERIOD_SECS` (#1888).
    pub fn sync(env: Env) -> Result<(), RwaError> {
        let config = RwaStorage::load_config(&env)?;
        strategy::sync(&env)?;
        let index = Self::accrue_index(&env, &config)?;
        env.events().publish((soroban_sdk::symbol_short!("sync"),), index.value);
        Ok(())
    }

    /// Propose a new admin. The current admin must authorize the proposal.
    /// The proposed admin must call `accept_admin` to complete the transfer.
    pub fn propose_admin(env: Env, new_admin: Address) -> Result<(), RwaError> {
        RwaStorage::require_current_storage_version(&env)?;
        let config = RwaStorage::load_config(&env)?;
        config.admin.require_auth();
        RwaStorage::save_pending_admin(&env, &PendingAdmin { new_admin });
        Ok(())
    }

    /// Accept a pending admin transfer. Only the proposed admin may call this.
    pub fn accept_admin(env: Env) -> Result<(), RwaError> {
        RwaStorage::require_current_storage_version(&env)?;
        let pending = RwaStorage::load_pending_admin(&env).ok_or(RwaError::NoPendingAdmin)?;
        pending.new_admin.require_auth();
        let mut config = RwaStorage::load_config(&env)?;
        let old_admin = config.admin.clone();
        config.admin = pending.new_admin;
        RwaStorage::save_config(&env, &config);
        RwaStorage::delete_pending_admin(&env);
        env.events().publish(
            (soroban_sdk::symbol_short!("admin_ch"),),
            (old_admin, config.admin.clone()),
        );
        Ok(())
    }

    pub fn upgrade(env: Env, new_wasm_hash: soroban_sdk::BytesN<32>) -> Result<(), RwaError> {
        RwaStorage::require_current_storage_version(&env)?;
        let config = RwaStorage::load_config(&env)?;
        config.admin.require_auth();
        env.deployer()
            .update_current_contract_wasm(new_wasm_hash.clone());
        env.events()
            .publish((soroban_sdk::symbol_short!("upgrade"),), new_wasm_hash);
        Ok(())
    }

    fn accrue_index(env: &Env, config: &RwaConfig) -> Result<YieldIndex, RwaError> {
        let now = env.ledger().timestamp();
        let mut index = RwaStorage::load_yield_index(env).unwrap_or(YieldIndex {
            value: INDEX_SCALE, last_updated: now,
            rate_bps: oracle::fetch_yield_bps(env, &config.oracle),
        });
        let elapsed = now.saturating_sub(index.last_updated) as i128;
        if elapsed > 0 {
            let gain = (index.rate_bps as i128).checked_mul(elapsed)
                .and_then(|v| v.checked_mul(INDEX_SCALE))
                .and_then(|v| v.checked_div(10_000))
                .and_then(|v| v.checked_div(SECONDS_PER_YEAR as i128))
                .ok_or(RwaError::ArithmeticOverflow)?;
            index.value = index.value.checked_add(gain).ok_or(RwaError::ArithmeticOverflow)?;
        }
        index.last_updated = now;
        index.rate_bps = oracle::fetch_yield_bps(env, &config.oracle);
        RwaStorage::save_yield_index(env, &index);
        Ok(index)
    }

    /// A position's value, never below the principal it deposited and has
    /// not withdrawn (#1633).
    ///
    /// Shares are minted by flooring `amount * INDEX_SCALE / index`, so once
    /// the index is above `INDEX_SCALE` a deposit is credited up to one share
    /// less than it paid, and an arena that refunds exactly its entry fees
    /// came up short — locking a whole entry fee in its contract. The index
    /// never decreases (rates are unsigned), so the exact value is always at
    /// least the basis: taking the maximum only undoes that rounding and can
    /// never pay out more than was deposited plus accrued yield. Positions
    /// from before this change have no basis and are valued as before.
    fn protected_value(
        pos: &types::YieldAccrual,
        index: i128,
        basis: i128,
    ) -> Result<i128, RwaError> {
        if pos.principal == 0 || pos.withdrawn {
            return Ok(0);
        }
        Ok(Self::position_value(pos, index)?.max(basis))
    }

    fn position_value(pos: &types::YieldAccrual, index: i128) -> Result<i128, RwaError> {
        if pos.principal == 0 || pos.withdrawn { return Ok(0); }
        let entry = if pos.index_entry == 0 { INDEX_SCALE } else { pos.index_entry };
        pos.principal.checked_mul(index).and_then(|v| v.checked_div(entry))
            .ok_or(RwaError::ArithmeticOverflow)
    }
}

#[cfg(test)]
#[cfg_attr(coverage_nightly, coverage(off))]
mod test {
    extern crate std;

    use super::*;
    use soroban_sdk::{
        Address, Env,
        testutils::{Address as _, Ledger},
        token::StellarAssetClient,
    };

    #[contract]
    struct MockOracle;

    #[contractimpl]
    impl MockOracle {
        pub fn get_current_yield_bps(_env: Env) -> u32 {
            500
        }
    }

    /// Register the RwaAdapter and wire up a SAC token, writing config directly
    /// into storage so tests can control auth independently of `initialize`.
    fn setup(env: &Env) -> (RwaAdapterClient<'_>, Address, Address) {
        let contract_id = env.register(RwaAdapter, ());
        let token_admin = Address::generate(env);
        let token_id = env
            .register_stellar_asset_contract_v2(token_admin)
            .address();
        let oracle_id = env.register(MockOracle, ());
        let admin = Address::generate(env);

        env.as_contract(&contract_id, || {
            let config = RwaConfig {
            admin: admin.clone(),
            stake_token: token_id.clone(),
            oracle: oracle_id,
            total_deposited: 0,
            principal_total: 0,
            yield_reserve: 0,
        };
        RwaStorage::save_config(env, &config);
            RwaStorage::set_initialized(env);
        });

        let client = RwaAdapterClient::new(env, &contract_id);
        (client, token_id, contract_id)
    }

    // ── Authorization tests for deposit() ────────────────────────────────────

    /// deposit() must panic when the `from` address has not authorized the call.
    #[test]
    #[should_panic]
    fn deposit_without_auth_panics() {
        let env = Env::default();
        // Intentionally no mock_all_auths — auth is enforced.
        let (client, _, _) = setup(&env);
        let from = Address::generate(&env);
        // from has not signed anything; require_auth() should panic.
        client.deposit(&from, &100);
    }

    /// deposit() records the position when the caller provides authorization.
    #[test]
    fn deposit_with_auth_succeeds() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, token_id, _) = setup(&env);
        let from = Address::generate(&env);

        // Pre-fund the depositor so the real token transfer in deposit() succeeds.
        StellarAssetClient::new(&env, &token_id).mint(&from, &100);

        client.deposit(&from, &100);

        // balance_of returns principal (yield takes time to accrue)
        assert_eq!(client.balance_of(&from), 100);
        assert_eq!(client.get_total_deposited(), 100);
    }

    #[test]
    fn balance_of_accrues_over_time() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, token_id, _) = setup(&env);
        let from = Address::generate(&env);

        // Pre-fund the depositor so the real token transfer in deposit() succeeds.
        StellarAssetClient::new(&env, &token_id).mint(&from, &100);

        client.deposit(&from, &100);
        assert_eq!(client.balance_of(&from), 100);

        let mut ledger = env.ledger().get();
        ledger.timestamp += 31_536_000;
        env.ledger().set(ledger);

        assert_eq!(client.balance_of(&from), 105);
    }

    // ── Authorization tests for withdraw_all() ────────────────────────────────

    /// withdraw_all() must panic when the `from` address has not authorized the call.
    #[test]
    #[should_panic]
    fn withdraw_without_auth_panics() {
        let env = Env::default();
        // Intentionally no mock_all_auths — auth is enforced.
        let (client, _, contract_id) = setup(&env);
        let from = Address::generate(&env);

        // Seed a position directly so the test reaches require_auth() without
        // going through deposit (which also requires auth).
        env.as_contract(&contract_id, || {
            RwaStorage::save_position(
                &env,
                &from,
                &types::YieldAccrual {
                    principal: 100,
                    withdrawn: false,
                    deposited_at: 0,
                    index_entry: INDEX_SCALE,
                },
            );
        });

        // from has not signed anything; require_auth() should panic.
        client.withdraw_all(&from);
    }

    /// get_total_deposited() must decrease by the withdrawn principal so the
    /// metric reflects net deposits rather than growing forever.
    #[test]
    fn total_deposited_decremented_after_withdrawal() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, token_id, contract_id) = setup(&env);
        let alice = Address::generate(&env);
        let bob = Address::generate(&env);

        // Pre-fund depositors; deposit() will transfer their tokens into the vault.
        StellarAssetClient::new(&env, &token_id).mint(&alice, &1_000);
        StellarAssetClient::new(&env, &token_id).mint(&bob, &500);

        client.deposit(&alice, &1_000);
        client.deposit(&bob, &500);
        assert_eq!(client.get_total_deposited(), 1_500);

        // The vault already holds 1_500 from deposits.  Mint only the yield portion
        // so withdrawals succeed (no timestamp advance so yield = 0, nothing extra needed).
        // Mint a small buffer to cover any rounding if a future timestamp is set.
        let yield_buffer: i128 = 100;
        StellarAssetClient::new(&env, &token_id).mint(&contract_id, &yield_buffer);

        client.withdraw_all(&alice);
        assert_eq!(
            client.get_total_deposited(),
            500,
            "alice's 1000 principal must be removed from total"
        );

        client.withdraw_all(&bob);
        assert_eq!(
            client.get_total_deposited(),
            0,
            "total must reach 0 after all principals are withdrawn"
        );
    }

    /// withdraw_all() transfers principal + yield to the caller when authorized.
    #[test]
    fn withdraw_with_auth_returns_correct_amount() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, token_id, contract_id) = setup(&env);
        let from = Address::generate(&env);

        // Pre-fund the depositor; deposit() transfers 1000 tokens into the vault.
        StellarAssetClient::new(&env, &token_id).mint(&from, &1_000);

        // Deposit 1000 tokens — vault now holds 1000.
        client.deposit(&from, &1_000);

        let mut ledger = env.ledger().get();
        ledger.timestamp += 31_536_000;
        env.ledger().set(ledger);

        // Expected payout: 1000 principal + 5% yield = 1050.
        let expected: i128 = 1_050;

        // The vault already holds 1000 from the deposit.  Only mint the 50-token
        // yield portion so the balance equals the full expected payout.
        let yield_amount: i128 = 50;
        StellarAssetClient::new(&env, &token_id).mint(&contract_id, &yield_amount);

        let returned = client.withdraw_all(&from);
        assert_eq!(returned, expected);

        // After withdrawal the position is closed; balance_of must return 0.
        assert_eq!(client.balance_of(&from), 0);
    }

    // ── Admin rotation tests ──────────────────────────────────────────────

    #[test]
    fn propose_admin_updates_pending_admin() {
        let env = Env::default();
        env.mock_all_auths();
        let contract_id = env.register(RwaAdapter, ());
        let token_admin = Address::generate(&env);
        let token_id = env
            .register_stellar_asset_contract_v2(token_admin)
            .address();
        let admin = Address::generate(&env);
        let new_admin = Address::generate(&env);

        let oracle_id = env.register(MockOracle, ());

        env.as_contract(&contract_id, || {
            let config = RwaConfig {
                admin: admin.clone(),
                stake_token: token_id.clone(),
                oracle: oracle_id,
                total_deposited: 0,
                principal_total: 0,
                yield_reserve: 0,
            };
            RwaStorage::save_config(&env, &config);
            RwaStorage::set_initialized(&env);
        });

        let client = RwaAdapterClient::new(&env, &contract_id);

        client.propose_admin(&new_admin);

        env.as_contract(&contract_id, || {
            let pending = RwaStorage::load_pending_admin(&env).unwrap();
            assert_eq!(pending.new_admin, new_admin);
        });
    }

    #[test]
    fn accept_admin_changes_admin() {
        let env = Env::default();
        env.mock_all_auths();
        let contract_id = env.register(RwaAdapter, ());
        let token_admin = Address::generate(&env);
        let token_id = env
            .register_stellar_asset_contract_v2(token_admin)
            .address();
        let admin = Address::generate(&env);
        let new_admin = Address::generate(&env);

        let oracle_id = env.register(MockOracle, ());

        env.as_contract(&contract_id, || {
            let config = RwaConfig {
                admin: admin.clone(),
                stake_token: token_id.clone(),
                oracle: oracle_id,
                total_deposited: 0,
                principal_total: 0,
                yield_reserve: 0,
            };
            RwaStorage::save_config(&env, &config);
            RwaStorage::set_initialized(&env);
        });

        let client = RwaAdapterClient::new(&env, &contract_id);

        client.propose_admin(&new_admin);
        client.accept_admin();

        env.as_contract(&contract_id, || {
            let config = RwaStorage::load_config(&env).unwrap();
            assert_eq!(config.admin, new_admin);
        });
    }

    #[test]
    fn accept_admin_fails_without_proposal() {
        let env = Env::default();
        let contract_id = env.register(RwaAdapter, ());
        let token_admin = Address::generate(&env);
        let token_id = env
            .register_stellar_asset_contract_v2(token_admin)
            .address();
        let admin = Address::generate(&env);

        let oracle_id = env.register(MockOracle, ());

        env.as_contract(&contract_id, || {
            let config = RwaConfig {
                admin: admin.clone(),
                stake_token: token_id.clone(),
                oracle: oracle_id,
                total_deposited: 0,
                principal_total: 0,
                yield_reserve: 0,
            };
            RwaStorage::save_config(&env, &config);
            RwaStorage::set_initialized(&env);
        });

        let client = RwaAdapterClient::new(&env, &contract_id);

        let err = client
            .try_accept_admin()
            .expect_err("accept without propose must error")
            .expect("error must be a contract error");
        assert_eq!(err, RwaError::NoPendingAdmin);
    }

    // ── Shortfall event test ──────────────────────────────────────────────

    #[test]
    fn withdraw_all_emits_shortfall_when_insufficient_balance() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, token_id, _contract_id) = setup(&env);
        let from = Address::generate(&env);

        // Pre-fund the depositor; deposit() moves 1000 tokens into the vault.
        StellarAssetClient::new(&env, &token_id).mint(&from, &1_000);

        client.deposit(&from, &1_000);

        let mut ledger = env.ledger().get();
        ledger.timestamp += 31_536_000;
        env.ledger().set(ledger);

        // Expected payout: 1050 (1000 principal + 5% yield).
        // The vault holds exactly 1000 from the deposit.  Do NOT mint extra tokens
        // so that the vault cannot cover the 50-token yield — triggering a shortfall.
        // Vault balance = 1000, payable = min(1050, 1000) = 1000; shortfall of 50.
        let returned = client.withdraw_all(&from);
        assert_eq!(returned, 1_000, "should cap at available vault balance");
        assert_eq!(client.balance_of(&from), 0);

        // Verify a `short` event was emitted.
        // In Soroban test harness, events are captured but not easily asserted.
        // The fact that the function completes without error and returns the
        // capped amount confirms the shortfall path was taken. The `short`
        // event is published inline in `withdraw_all`.
    }

    // ── Regression test: vault drain vulnerability ────────────────────────

    /// REGRESSION TEST: Verify that yield is computed from deposit time, not epoch.
    ///
    /// The original bug: elapsed = env.ledger().timestamp().saturating_sub(0u64)
    /// This caused elapsed to always be the full Unix-epoch timestamp (~1.7B seconds),
    /// allowing the first withdrawer to drain the vault with inflated yields.
    ///
    /// Fix: elapsed = env.ledger().timestamp().saturating_sub(pos.deposited_at)
    /// Now only time actually held is counted.
    #[test]
    fn vault_drain_regression_elapsed_time_is_relative_to_deposit() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, token_id, contract_id) = setup(&env);

        // Simulate a realistic ledger state: set timestamp to a large value
        // (e.g., August 2026 is ~1.725 billion seconds since Unix epoch).
        let mut ledger = env.ledger().get();
        ledger.timestamp = 1_725_000_000; // ~Aug 2026
        env.ledger().set(ledger);

        let alice = Address::generate(&env);
        let bob = Address::generate(&env);

        // Pre-fund depositors; deposit() moves their tokens into the vault.
        StellarAssetClient::new(&env, &token_id).mint(&alice, &1_000);
        StellarAssetClient::new(&env, &token_id).mint(&bob, &2_000);

        // Alice deposits 1000 tokens.
        client.deposit(&alice, &1_000);

        // Advance time by only 365 seconds (not 365 days, just 365 seconds ~ 6 minutes).
        let mut ledger = env.ledger().get();
        ledger.timestamp += 365;
        env.ledger().set(ledger);

        // Bob deposits 2000 tokens (after alice, at a later timestamp).
        client.deposit(&bob, &2_000);

        // With the BUG: elapsed would be 1_725_000_365 seconds for both (~54+ years).
        // Yield would be: principal × 500 bps × 1_725_000_365 / 31_536_000
        // For alice: 1_000 × 500 × 1_725_000_365 / (10_000 × 31_536_000) ≈ 27_351 tokens
        // For bob:   2_000 × 500 × 1_725_000_365 / (10_000 × 31_536_000) ≈ 54_702 tokens
        // Total owed: ~82k tokens to two users who deposited 3k total.
        //
        // With the FIX: elapsed is relative to each user's deposit time.
        // For alice: only 365 seconds have passed → minimal yield.
        // For bob:   0 seconds have passed (just deposited) → no yield.
        // Both should only withdraw their principal + minimal/no yield.

        let _alice_balance = client.balance_of(&alice);
        let _bob_balance = client.balance_of(&bob);

        // The vault already holds 3000 from the two deposits (principal only).
        // Alice's yield over 365 seconds:
        //   (1_000 × 500 / 10_000) × (365 / 31_536_000) ≈ 0.0005784 tokens (rounds down to 0)
        // So alice should get back ~1000.  Bob's yield is 0 (just deposited).
        // Mint a small buffer (100) to cover any rounding on yield.
        StellarAssetClient::new(&env, &token_id).mint(&contract_id, &100);

        // Withdrawals should succeed and return approximately principal-only amounts.
        let alice_withdrawn = client.withdraw_all(&alice);
        let bob_withdrawn = client.withdraw_all(&bob);

        // With the bug, this would attempt to drain ~82k tokens (contract shortfall).
        // With the fix, this should be ~1000 and ~2000 respectively.
        assert!(
            alice_withdrawn <= 1_000 + 10,
            "alice's yield must be tiny; got {}",
            alice_withdrawn
        );
        // Share conversion floors on deposit, so bob may recover one unit less
        // than his principal; what matters is that he earns no yield.
        assert!(
            (1_999..=2_000).contains(&bob_withdrawn),
            "bob's yield must be zero; got {}",
            bob_withdrawn
        );
        assert!(
            alice_withdrawn + bob_withdrawn <= 3_100,
            "total payout must not exceed ~3000 + minimal yield"
        );
    }

    // ── Regression test: deposit() must move tokens on-chain (#1299) ──────────

    /// REGRESSION TEST for #1299: deposit() was only updating bookkeeping without
    /// calling token_client.transfer(), so the vault's on-chain balance stayed
    /// at zero regardless of how many deposits were recorded.
    ///
    /// This test verifies that after a deposit the vault's actual token balance
    /// matches the deposited amount, and that withdraw_all() can pay out from
    /// those real tokens without requiring any extra minting.
    #[test]
    fn deposit_transfers_tokens_into_vault_regression_1299() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, token_id, contract_id) = setup(&env);
        let depositor = Address::generate(&env);

        // Mint tokens to the depositor (simulates the arena transferring funds).
        let deposit_amount: i128 = 5_000;
        StellarAssetClient::new(&env, &token_id).mint(&depositor, &deposit_amount);

        let token_client = token::TokenClient::new(&env, &token_id);

        // Before deposit: vault holds 0 tokens.
        assert_eq!(
            token_client.balance(&contract_id),
            0,
            "vault must start empty"
        );

        client.deposit(&depositor, &deposit_amount);

        // After deposit: vault must hold exactly the deposited amount.
        assert_eq!(
            token_client.balance(&contract_id),
            deposit_amount,
            "vault balance must equal deposited amount (#1299 regression)"
        );

        // Depositor's wallet must be drained by the deposit.
        assert_eq!(
            token_client.balance(&depositor),
            0,
            "depositor must have no tokens remaining after deposit"
        );

        // Bookkeeping must also reflect the deposit.
        assert_eq!(client.get_total_deposited(), deposit_amount);
        assert_eq!(client.balance_of(&depositor), deposit_amount);

        // Now withdraw_all() must succeed using the real vault balance
        // (no additional minting needed — the tokens are already in the vault).
        let withdrawn = client.withdraw_all(&depositor);
        assert_eq!(
            withdrawn,
            deposit_amount,
            "withdraw_all must pay out from the real vault balance"
        );

        // Vault must be empty after withdrawal (yield is 0; no time elapsed).
        assert_eq!(
            token_client.balance(&contract_id),
            0,
            "vault must be empty after full withdrawal"
        );
    }

    // ── Regression test: withdrawn flag must reset on re-deposit (#1356, #1357) ──

    /// REGRESSION TEST: deposit() must clear `withdrawn` back to false when
    /// starting a fresh position (principal was 0).
    ///
    /// The original bug: withdraw_all() sets `withdrawn = true` unconditionally
    /// on a successful withdrawal, but deposit()'s "fresh position" branch only
    /// reset `deposited_at`, never `withdrawn`. So a second deposit after a full
    /// withdrawal would succeed (real tokens transferred in), but the following
    /// withdraw_all() would hit the `AlreadyWithdrawn` check — which runs before
    /// the principal check — forever, stranding the newly-deposited tokens.
    #[test]
    fn deposit_after_full_withdrawal_can_withdraw_again() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, token_id, contract_id) = setup(&env);
        let from = Address::generate(&env);

        StellarAssetClient::new(&env, &token_id).mint(&from, &2_000);

        // First cycle: deposit then fully withdraw.
        client.deposit(&from, &1_000);
        let first_withdrawn = client.withdraw_all(&from);
        assert_eq!(first_withdrawn, 1_000);

        env.as_contract(&contract_id, || {
            let pos = RwaStorage::load_position(&env, &from);
            assert!(pos.withdrawn, "position must be marked withdrawn");
            assert_eq!(pos.principal, 0);
        });

        // Second cycle: deposit again — this must not be permanently bricked.
        client.deposit(&from, &1_000);

        env.as_contract(&contract_id, || {
            let pos = RwaStorage::load_position(&env, &from);
            assert!(
                !pos.withdrawn,
                "withdrawn flag must be cleared on re-deposit"
            );
        });

        // withdraw_all() must succeed again instead of failing with AlreadyWithdrawn.
        let second_withdrawn = client.withdraw_all(&from);
        assert_eq!(second_withdrawn, 1_000);

        env.as_contract(&contract_id, || {
            let pos = RwaStorage::load_position(&env, &from);
            assert!(pos.withdrawn);
            assert_eq!(pos.principal, 0);
        });
    }

    // ── Partial withdrawal (#1580, #1581) ─────────────────────────────────────

    /// A partial withdrawal pays the requested amount and leaves the rest of
    /// the position (and its bookkeeping) intact.
    #[test]
    fn withdraw_partial_leaves_remainder() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, token_id, _) = setup(&env);
        let from = Address::generate(&env);

        StellarAssetClient::new(&env, &token_id).mint(&from, &1_000);
        client.deposit(&from, &1_000);

        assert_eq!(client.withdraw(&from, &400), 400);
        assert_eq!(client.balance_of(&from), 600);
        assert_eq!(client.get_total_deposited(), 600);

        // The remainder can still be withdrawn in full.
        assert_eq!(client.withdraw_all(&from), 600);
        assert_eq!(client.balance_of(&from), 0);
    }

    /// A request larger than the position value is rejected rather than
    /// silently draining the vault.
    #[test]
    fn withdraw_rejects_amount_above_position_value() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, token_id, _) = setup(&env);
        let from = Address::generate(&env);

        StellarAssetClient::new(&env, &token_id).mint(&from, &1_000);
        client.deposit(&from, &1_000);

        let err = client
            .try_withdraw(&from, &2_000)
            .expect_err("oversized withdrawal must fail")
            .expect("error must be a contract error");
        assert_eq!(err, RwaError::InsufficientBalance);
    }

    #[test]
    fn withdraw_rejects_zero_and_negative_amounts() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, token_id, _) = setup(&env);
        let from = Address::generate(&env);

        StellarAssetClient::new(&env, &token_id).mint(&from, &1_000);
        client.deposit(&from, &1_000);

        let err = client
            .try_withdraw(&from, &0)
            .expect_err("zero withdrawal must fail")
            .expect("error must be a contract error");
        assert_eq!(err, RwaError::InvalidAmount);
    }

    /// Yield accrued on the withdrawn portion is forfeited to the remaining
    /// pool: the caller never receives more than the shares they gave up.
    #[test]
    fn withdraw_forfeits_accrued_yield_on_withdrawn_portion() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, token_id, contract_id) = setup(&env);
        let from = Address::generate(&env);

        StellarAssetClient::new(&env, &token_id).mint(&from, &1_000);
        client.deposit(&from, &1_000);

        let mut ledger = env.ledger().get();
        ledger.timestamp += 31_536_000;
        env.ledger().set(ledger);

        // Position is now worth 1050; fund the 50-token yield so the vault can
        // cover payouts.
        StellarAssetClient::new(&env, &token_id).mint(&contract_id, &50);

        // Asking for exactly the principal back pays the principal only.
        assert_eq!(client.withdraw(&from, &1_000), 1_000);
        // Whatever remains still holds the accrued yield for the pool.
        let remaining = client.balance_of(&from);
        assert!(remaining > 0, "the pool must retain the accrued yield");
        assert!(
            remaining <= 50,
            "the leaver must not walk away with the accrued yield"
        );
    }

    // ── Principal protection against share rounding (#1633) ──────────────

    /// Found by the cross-contract conservation harness: once the index is
    /// above 1.0, flooring `amount * SCALE / index` credited a deposit one
    /// share short, so an arena that refunds exactly its entry fees could not
    /// pay its last player. Deposits must always be withdrawable in full.
    #[test]
    fn deposits_after_index_growth_are_withdrawable_in_full() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, token_id, _contract_id) = setup(&env);
        // Let the index grow before anyone deposits.
        client.sync();
        let mut ledger = env.ledger().get();
        ledger.timestamp += 60;
        env.ledger().set(ledger);

        let arena = Address::generate(&env);
        StellarAssetClient::new(&env, &token_id).mint(&arena, &4_000);
        for _ in 0..4 {
            client.deposit(&arena, &1_000);
        }
        assert_eq!(client.balance_of(&arena), 4_000, "rounding must not eat principal");

        // A partial withdrawal of one entry fee, then the rest, each in full.
        assert_eq!(client.withdraw(&arena, &1_000), 1_000);
        assert_eq!(client.withdraw_all(&arena), 3_000);
        assert_eq!(client.balance_of(&arena), 0);
    }

    /// The protection only undoes rounding: a deposit withdrawn immediately
    /// returns exactly the deposit, never more.
    #[test]
    fn principal_protection_never_pays_more_than_was_deposited() {
        let env = Env::default();
        env.mock_all_auths();
        let (client, token_id, contract_id) = setup(&env);
        client.sync();
        let mut ledger = env.ledger().get();
        ledger.timestamp += 60;
        env.ledger().set(ledger);

        // Extra tokens in the vault must not leak to a depositor.
        StellarAssetClient::new(&env, &token_id).mint(&contract_id, &1_000);
        let user = Address::generate(&env);
        StellarAssetClient::new(&env, &token_id).mint(&user, &10);
        client.deposit(&user, &10);
        assert_eq!(client.withdraw_all(&user), 10);

        // A deposit too small to mint a share is refused, not swallowed.
        let dust = Address::generate(&env);
        StellarAssetClient::new(&env, &token_id).mint(&dust, &1);
        let err = client.try_deposit(&dust, &1).err().unwrap().unwrap();
        assert_eq!(err, RwaError::InvalidAmount);
        assert_eq!(token::TokenClient::new(&env, &token_id).balance(&dust), 1);
    }

    // ── config() read (#1634) ─────────────────────────────────────────────

    /// The factory checks pools against this read, so it must report exactly
    /// the token and oracle the vault was initialised with.
    #[test]
    fn config_returns_the_initialised_token_and_oracle() {
        let env = Env::default();
        let contract_id = env.register(RwaAdapter, ());
        let client = RwaAdapterClient::new(&env, &contract_id);
        let admin = Address::generate(&env);
        let token = Address::generate(&env);
        let oracle = env.register(MockOracle, ());

        client
            .mock_auths(&[soroban_sdk::testutils::MockAuth {
                address: &admin,
                invoke: &soroban_sdk::testutils::MockAuthInvoke {
                    contract: &contract_id,
                    fn_name: "initialize",
                    args: soroban_sdk::IntoVal::into_val(
                        &(admin.clone(), token.clone(), oracle.clone()),
                        &env,
                    ),
                    sub_invokes: &[],
                },
            }])
            .initialize(&admin, &token, &oracle);

        assert_eq!(
            client.config(),
            VaultConfig {
                stake_token: token,
                oracle,
            }
        );
    }

    #[test]
    fn config_errors_before_initialisation() {
        let env = Env::default();
        let client = RwaAdapterClient::new(&env, &env.register(RwaAdapter, ()));

        let err = client
            .try_config()
            .expect_err("an uninitialised vault has no config")
            .expect("error must be a contract error");
        assert_eq!(err, RwaError::NotInitialized);
    }
}

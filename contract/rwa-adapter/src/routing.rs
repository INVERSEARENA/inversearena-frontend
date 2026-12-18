//! Strategy routing, governance and yield-reserve entrypoint bodies (#1942).
//!
//! Called from the `#[contractimpl]` wrappers in `lib.rs`; behaviour is unchanged.
#![allow(unused_imports)]

use soroban_sdk::{Address, BytesN, Env, Vec, token};

use crate::accounting;
use crate::events;
use crate::oracle;
use crate::storage::RwaStorage;
use crate::strategy;
use crate::types::{self, RwaConfig, RwaError};

/// Register `strategy` with an allocation cap. `cap_bps` is a fraction of
/// total strategy assets (`10_000` = 100%). The address must be an
/// approved vault on the factory set by `set_factory`, and must not report a
/// vault or token other than this adapter's.
pub(crate) fn add_strategy(env: Env, strategy: Address, cap_bps: u32) -> Result<(), RwaError> {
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
pub(crate) fn remove_strategy(env: Env, strategy: Address) -> Result<(), RwaError> {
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
pub(crate) fn rebalance(env: Env, from: Address, to: Address, amount: i128) -> Result<(), RwaError> {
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

pub(crate) fn get_strategies(env: Env) -> soroban_sdk::Vec<types::StrategyRecord> {
    RwaStorage::load_strategies(&env)
}

/// Checkpoint the index using the previous rate, then begin applying the
/// oracle's current rate from this ledger onward.
///
/// With strategies registered, also check their reported assets and
/// accept their yield, at most once per `YIELD_PERIOD_SECS` (#1888).
pub(crate) fn sync(env: Env) -> Result<(), RwaError> {
    let config = RwaStorage::load_config(&env)?;
    strategy::sync(&env)?;
    let index = accounting::accrue_index(&env, &config)?;
    env.events().publish((soroban_sdk::symbol_short!("sync"),), index.value);
    Ok(())
}


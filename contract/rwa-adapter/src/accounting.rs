//! Deposit accounting: yield-index accrual and position valuation (#1942).
//!
//! These helpers are free functions so `lib.rs` can keep the `#[contractimpl]`
//! block as the only public surface. Behaviour is unchanged.

#![allow(unused_imports)]

use soroban_sdk::{token, Address, Env};

use crate::storage::RwaStorage;
use crate::types::{RwaConfig, RwaError, VaultConfig, YieldIndex};
use crate::{events, oracle, strategy, INDEX_SCALE, SECONDS_PER_YEAR};

pub(crate) fn accrue_index(env: &Env, config: &RwaConfig) -> Result<YieldIndex, RwaError> {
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
pub(crate) fn protected_value(
    pos: &crate::types::YieldAccrual,
    index: i128,
    basis: i128,
) -> Result<i128, RwaError> {
    if pos.principal == 0 || pos.withdrawn {
        return Ok(0);
    }
    Ok(position_value(pos, index)?.max(basis))
}

pub(crate) fn position_value(pos: &crate::types::YieldAccrual, index: i128) -> Result<i128, RwaError> {
    if pos.principal == 0 || pos.withdrawn { return Ok(0); }
    let entry = if pos.index_entry == 0 { INDEX_SCALE } else { pos.index_entry };
    pos.principal.checked_mul(index).and_then(|v| v.checked_div(entry))
        .ok_or(RwaError::ArithmeticOverflow)
}
pub(crate) fn deposit(env: Env, from: Address, amount: i128) -> Result<(), RwaError> {
    RwaStorage::require_current_storage_version(&env)?;
    if RwaStorage::strategy_count(&env) > 0 {
        return strategy::deposit(&env, &from, amount);
    }
    from.require_auth();
    if amount <= 0 {
        return Err(RwaError::InvalidAmount);
    }
    let config = RwaStorage::load_config(&env)?;
    let index = accrue_index(&env, &config)?;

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

pub(crate) fn withdraw_all(env: Env, from: Address) -> Result<i128, RwaError> {
    RwaStorage::require_current_storage_version(&env)?;
    if RwaStorage::strategy_count(&env) > 0 {
        return strategy::withdraw_all(&env, &from);
    }
    from.require_auth();
    let config = RwaStorage::load_config(&env)?;
    let index = accrue_index(&env, &config)?;

    let pos = RwaStorage::load_position(&env, &from);
    if pos.principal == 0 {
        return Err(RwaError::NoDeposit);
    }
    if pos.withdrawn {
        return Err(RwaError::AlreadyWithdrawn);
    }

    let basis = RwaStorage::load_basis(&env, &from);
    let total = protected_value(&pos, index.value, basis)?;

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
pub(crate) fn withdraw(env: Env, from: Address, amount: i128) -> Result<i128, RwaError> {
    RwaStorage::require_current_storage_version(&env)?;
    if RwaStorage::strategy_count(&env) > 0 {
        return strategy::withdraw(&env, &from, amount);
    }
    from.require_auth();
    if amount <= 0 {
        return Err(RwaError::InvalidAmount);
    }
    let config = RwaStorage::load_config(&env)?;
    let index = accrue_index(&env, &config)?;

    let pos = RwaStorage::load_position(&env, &from);
    if pos.principal == 0 {
        return Err(RwaError::NoDeposit);
    }
    if pos.withdrawn {
        return Err(RwaError::AlreadyWithdrawn);
    }

    let basis = RwaStorage::load_basis(&env, &from);
    let value = protected_value(&pos, index.value, basis)?;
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

pub(crate) fn balance_of(env: Env, user: Address) -> i128 {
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
                accrue_index(&env, &config)
                    .and_then(|index| protected_value(&pos, index.value, basis))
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
pub(crate) fn config(env: Env) -> Result<VaultConfig, RwaError> {
    let config = RwaStorage::load_config(&env)?;
    Ok(VaultConfig {
        stake_token: config.stake_token,
        oracle: config.oracle,
    })
}

pub(crate) fn get_principal_total(env: Env) -> i128 {
    RwaStorage::load_config(&env)
        .map(|c| c.principal_total)
        .unwrap_or(0)
}

pub(crate) fn get_yield_reserve(env: Env) -> i128 {
    RwaStorage::load_config(&env)
        .map(|c| c.yield_reserve)
        .unwrap_or(0)
}

/// Net assets owed to depositors. With strategies registered this is the
/// sum of `strategy.total_assets()`; otherwise it is the legacy counter.
pub(crate) fn get_total_deposited(env: Env) -> i128 {
    if RwaStorage::strategy_count(&env) > 0 {
        return strategy::total_assets(&env);
    }
    RwaStorage::load_config(&env)
        .map(|c| c.total_deposited)
        .unwrap_or(0)
}


#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::YieldAccrual;

    fn position(principal: i128, index_entry: i128, withdrawn: bool) -> YieldAccrual {
        YieldAccrual {
            principal,
            withdrawn,
            deposited_at: 0,
            index_entry,
        }
    }

    #[test]
    fn position_value_scales_by_index_over_entry() {
        let pos = position(100, INDEX_SCALE * 2, false);
        assert_eq!(position_value(&pos, INDEX_SCALE * 3).unwrap(), 150);
    }

    #[test]
    fn legacy_position_without_entry_uses_unit_index() {
        let pos = position(100, 0, false);
        assert_eq!(position_value(&pos, INDEX_SCALE * 2).unwrap(), 200);
    }

    #[test]
    fn withdrawn_or_empty_positions_are_worth_nothing() {
        assert_eq!(position_value(&position(100, INDEX_SCALE, true), INDEX_SCALE).unwrap(), 0);
        assert_eq!(position_value(&position(0, INDEX_SCALE, false), INDEX_SCALE).unwrap(), 0);
    }

    #[test]
    fn protected_value_never_falls_below_the_basis() {
        let pos = position(100, INDEX_SCALE * 2, false);
        // Exact value is 50 at index == entry / 2, but the deposited basis is 100.
        assert_eq!(protected_value(&pos, INDEX_SCALE, 100).unwrap(), 100);
    }
}

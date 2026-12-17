//! Yield-source boundary for the RWA adapter (#1848).
//!
//! Depositor accounting (who is owed what) stays in the adapter as shares of
//! `total_assets`. Where the tokens sit is a `Strategy`: `deposit`,
//! `withdraw`, and `total_assets`. Arenas keep calling `deposit`,
//! `withdraw`, `withdraw_all`, and `balance_of`.
//!
//! Strategies are not trusted (#1888):
//!
//! - Every `deposit` and `withdraw` is measured by the adapter's own token
//!   balance before and after the call. Return values are ignored.
//! - The adapter keeps a book per strategy: what it moved in and out, plus
//!   yield accepted at past syncs. A `total_assets` report counts only up to
//!   the book plus the yield cap (`YIELD_CAP_BPS` of all booked assets per
//!   `YIELD_PERIOD_SECS` since the last sync).
//! - Reporting more than that aborts `sync` and a `rebalance` into the
//!   strategy. Player deposits and withdrawals, and a `rebalance` out, use
//!   the capped value instead: tokens can be sent to a strategy by anyone, so
//!   aborting there would let a donation lock every player's funds.

use crate::events;
use crate::storage::RwaStorage;
use crate::types::{RwaError, StrategyRecord};
use soroban_sdk::{Address, Env, Vec, contractclient, token};

const BPS: i128 = 10_000;

/// Yield accepted per period, as a fraction of all booked assets: 1% a day.
pub const YIELD_CAP_BPS: i128 = 100;
pub const YIELD_PERIOD_SECS: u64 = 86_400;

/// Largest amount moved to test the stake token for transfer fees. Big enough
/// that a fee of one basis point is not rounded away.
const FEE_PROBE_AMOUNT: i128 = 10_000;

/// Client for a yield source. `IdleStrategy` is the reference implementation.
#[contractclient(name = "StrategyClient")]
pub trait Strategy {
    fn deposit(env: Env, from: Address, amount: i128);
    fn withdraw(env: Env, to: Address, amount: i128) -> i128;
    fn total_assets(env: Env) -> i128;
}

/// Binding views of strategies that fix their vault and token at
/// initialization (#1882).
#[contractclient(name = "StrategyBindingClient")]
pub trait StrategyBinding {
    fn vault(env: Env) -> Address;
    fn token(env: Env) -> Address;
}

/// Same method the factory exposes as `is_approved_vault`.
#[contractclient(name = "ApprovedVaultClient")]
pub trait ApprovedVault {
    fn is_approved_vault(env: Env, vault: Address) -> bool;
}

fn reported_assets(env: &Env, strategy: &Address) -> i128 {
    StrategyClient::new(env, strategy).total_assets().max(0)
}

/// A strategy registered before books were kept starts from its own report,
/// the only record there is of what it holds.
fn book_of(env: &Env, strategy: &Address) -> i128 {
    RwaStorage::strategy_book(env, strategy).unwrap_or_else(|| reported_assets(env, strategy))
}

/// How far above its book each strategy may currently report.
pub fn yield_allowance(env: &Env) -> i128 {
    let mut booked = 0i128;
    for strategy in RwaStorage::load_strategies(env).iter() {
        booked = booked.saturating_add(book_of(env, &strategy.address));
    }
    let now = env.ledger().timestamp();
    let elapsed = now.saturating_sub(RwaStorage::strategy_synced_at(env).unwrap_or(now));
    let periods = (elapsed / YIELD_PERIOD_SECS).max(1) as i128;
    booked.saturating_mul(YIELD_CAP_BPS).saturating_mul(periods) / BPS
}

/// The part of a strategy's report the adapter believes.
fn credited_assets(env: &Env, strategy: &Address, allowance: i128) -> i128 {
    let ceiling = book_of(env, strategy).saturating_add(allowance);
    reported_assets(env, strategy).min(ceiling)
}

/// Like `credited_assets`, but a report above the ceiling is an error.
pub fn checked_assets(env: &Env, strategy: &Address, allowance: i128) -> Result<i128, RwaError> {
    let reported = reported_assets(env, strategy);
    if reported > book_of(env, strategy).saturating_add(allowance) {
        return Err(RwaError::StrategyOverReported);
    }
    Ok(reported)
}

pub fn total_assets(env: &Env) -> i128 {
    let allowance = yield_allowance(env);
    let mut sum = RwaStorage::surplus(env);
    for strategy in RwaStorage::load_strategies(env).iter() {
        sum = sum.saturating_add(credited_assets(env, &strategy.address, allowance));
    }
    sum
}

/// Check every strategy's report and, once per period, accept the yield in
/// it. A loss leaves the book alone, so a strategy can recover up to what it
/// was given without counting as yield.
pub fn sync(env: &Env) -> Result<(), RwaError> {
    let now = env.ledger().timestamp();
    let allowance = yield_allowance(env);
    // Accepting more often would let repeated syncs compound the cap.
    let accept = match RwaStorage::strategy_synced_at(env) {
        Some(last) => now.saturating_sub(last) >= YIELD_PERIOD_SECS,
        None => true,
    };
    for strategy in RwaStorage::load_strategies(env).iter() {
        let reported = checked_assets(env, &strategy.address, allowance)?;
        if accept {
            let book = book_of(env, &strategy.address).max(reported);
            RwaStorage::set_strategy_book(env, &strategy.address, book);
        }
    }
    if accept {
        RwaStorage::set_strategy_synced_at(env, now);
    }
    Ok(())
}

/// Hand `amount` to a strategy and confirm it took exactly that.
pub fn push_to(env: &Env, strategy: &Address, amount: i128) -> Result<(), RwaError> {
    let token = token::TokenClient::new(env, &RwaStorage::load_config(env)?.stake_token);
    let adapter = env.current_contract_address();
    let book = book_of(env, strategy);
    let before = token.balance(&adapter);
    StrategyClient::new(env, strategy).deposit(&adapter, &amount);
    if before.checked_sub(token.balance(&adapter)) != Some(amount) {
        return Err(RwaError::StrategyDepositMismatch);
    }
    let book = book.checked_add(amount).ok_or(RwaError::ArithmeticOverflow)?;
    RwaStorage::set_strategy_book(env, strategy, book);
    Ok(())
}

/// Ask a strategy for `amount` and return what actually arrived, which is
/// never less. A strategy may round its payment up; the caller accounts for
/// the extra. `None` means the strategy reverted and nothing moved.
pub fn pull_from(env: &Env, strategy: &Address, amount: i128) -> Result<Option<i128>, RwaError> {
    let token = token::TokenClient::new(env, &RwaStorage::load_config(env)?.stake_token);
    let adapter = env.current_contract_address();
    let book = book_of(env, strategy);
    let reported = reported_assets(env, strategy);
    let before = token.balance(&adapter);
    if StrategyClient::new(env, strategy).try_withdraw(&adapter, &amount).is_err() {
        return Ok(None);
    }
    let received = token.balance(&adapter).saturating_sub(before);
    if received < amount {
        return Err(RwaError::StrategyShortPaid);
    }
    RwaStorage::set_strategy_book(env, strategy, book_after(book, reported, received)?);
    Ok(Some(received))
}

/// The book left after `received` came out of a strategy. One that had lost
/// part of its book gives up a proportional share of it, so paying out all it
/// has left empties the book too.
fn book_after(book: i128, reported: i128, received: i128) -> Result<i128, RwaError> {
    if reported >= book {
        return Ok(book.saturating_sub(received).max(0));
    }
    if received >= reported {
        return Ok(0);
    }
    book.checked_mul(reported - received)
        .and_then(|v| v.checked_div(reported))
        .ok_or(RwaError::ArithmeticOverflow)
}

/// Reject a stake token that takes a fee on transfer: every balance delta
/// above would then be short.
///
/// The test needs some tokens to move: a transfer from the adapter to itself,
/// or a round trip from the admin. If neither holds any, it is left to the
/// first deposit, which measures what arrives in the same way.
pub fn reject_transfer_fees(env: &Env, admin: &Address) -> Result<(), RwaError> {
    let token = token::TokenClient::new(env, &RwaStorage::load_config(env)?.stake_token);
    let adapter = env.current_contract_address();
    let held = token.balance(&adapter);
    if held > 0 {
        token.transfer(&adapter, &adapter, &held.min(FEE_PROBE_AMOUNT));
        return require_balance(&token, &adapter, held);
    }
    let amount = token.balance(admin).min(FEE_PROBE_AMOUNT);
    if amount > 0 {
        token.transfer(admin, &adapter, &amount);
        require_balance(&token, &adapter, amount)?;
        token.transfer(&adapter, admin, &amount);
    }
    Ok(())
}

fn require_balance(
    token: &token::TokenClient,
    holder: &Address,
    expected: i128,
) -> Result<(), RwaError> {
    if token.balance(holder) != expected {
        return Err(RwaError::FeeOnTransferToken);
    }
    Ok(())
}

pub fn shares_value(env: &Env, user: &Address) -> i128 {
    let shares = RwaStorage::user_shares(env, user);
    let supply = RwaStorage::share_supply(env);
    if shares <= 0 || supply <= 0 {
        return 0;
    }
    let assets = total_assets(env);
    shares.saturating_mul(assets) / supply
}

pub fn deposit(env: &Env, from: &Address, amount: i128) -> Result<(), RwaError> {
    from.require_auth();
    // Strategies pull tokens from this contract. That auth has to be
    // recorded on this invocation or the nested transfer is rejected.
    env.current_contract_address().require_auth();
    if amount <= 0 {
        return Err(RwaError::InvalidAmount);
    }
    let config = RwaStorage::load_config(env)?;
    let assets_before = total_assets(env);
    let supply = RwaStorage::share_supply(env);
    let minted = if supply == 0 || assets_before == 0 {
        amount
    } else {
        amount
            .checked_mul(supply)
            .and_then(|v| v.checked_div(assets_before))
            .ok_or(RwaError::ArithmeticOverflow)?
    };
    if minted == 0 {
        return Err(RwaError::InvalidAmount);
    }

    // An idle pool has no yield to accept; start the clock with its first
    // deposit so the cap does not build up while it is empty.
    if supply == 0 {
        RwaStorage::set_strategy_synced_at(env, env.ledger().timestamp());
    }

    let token = token::TokenClient::new(env, &config.stake_token);
    let adapter = env.current_contract_address();
    let before = token.balance(&adapter);
    token.transfer(from, &adapter, &amount);
    require_balance(
        &token,
        &adapter,
        before.checked_add(amount).ok_or(RwaError::ArithmeticOverflow)?,
    )?;
    allocate(env, amount)?;

    let next_user = RwaStorage::user_shares(env, from)
        .checked_add(minted)
        .ok_or(RwaError::ArithmeticOverflow)?;
    let next_supply = supply
        .checked_add(minted)
        .ok_or(RwaError::ArithmeticOverflow)?;
    RwaStorage::set_user_shares(env, from, next_user);
    RwaStorage::set_share_supply(env, next_supply);
    events::deposited(env, from, amount);
    Ok(())
}

pub fn withdraw_all(env: &Env, from: &Address) -> Result<i128, RwaError> {
    from.require_auth();
    let shares = RwaStorage::user_shares(env, from);
    if shares <= 0 {
        return Err(RwaError::NoDeposit);
    }
    let supply = RwaStorage::share_supply(env);
    let assets = total_assets(env);
    let owed = if supply <= 0 {
        0
    } else {
        shares.saturating_mul(assets) / supply
    };
    settle(env, from, shares, owed)
}

pub fn withdraw(env: &Env, from: &Address, amount: i128) -> Result<i128, RwaError> {
    from.require_auth();
    if amount <= 0 {
        return Err(RwaError::InvalidAmount);
    }
    let shares = RwaStorage::user_shares(env, from);
    if shares <= 0 {
        return Err(RwaError::NoDeposit);
    }
    let supply = RwaStorage::share_supply(env);
    let assets = total_assets(env);
    let value = if supply <= 0 {
        0
    } else {
        shares.saturating_mul(assets) / supply
    };
    if amount > value {
        return Err(RwaError::InsufficientBalance);
    }
    let burn = if amount >= value || assets == 0 {
        shares
    } else {
        let numerator = amount
            .checked_mul(supply)
            .ok_or(RwaError::ArithmeticOverflow)?;
        let rounded = numerator
            .checked_add(assets - 1)
            .ok_or(RwaError::ArithmeticOverflow)?
            .checked_div(assets)
            .ok_or(RwaError::ArithmeticOverflow)?;
        core::cmp::min(rounded, shares)
    };
    settle(env, from, burn, amount)
}

/// Pull `owed` from strategies in registration order, then pay `from`.
/// A reverting strategy is skipped; one that pays less than it was asked for
/// aborts the call. If the rest cannot cover `owed`, the call returns an
/// error and the host rolls the attempt back.
fn settle(env: &Env, from: &Address, burn: i128, owed: i128) -> Result<i128, RwaError> {
    env.current_contract_address().require_auth();
    let config = RwaStorage::load_config(env)?;
    if owed > 0 {
        pull(env, owed)?;
        let token = token::TokenClient::new(env, &config.stake_token);
        let adapter = env.current_contract_address();
        token.transfer(&adapter, from, &owed);
    }
    let left = RwaStorage::user_shares(env, from).saturating_sub(burn);
    RwaStorage::set_user_shares(env, from, left);
    RwaStorage::set_share_supply(env, RwaStorage::share_supply(env).saturating_sub(burn));
    events::withdrawn(env, from, owed);
    Ok(owed)
}

fn allocate(env: &Env, amount: i128) -> Result<(), RwaError> {
    let allowance = yield_allowance(env);
    let assets_now = total_assets(env);
    let total_after = assets_now
        .checked_add(amount)
        .ok_or(RwaError::ArithmeticOverflow)?;
    let mut left = amount;
    for strategy in RwaStorage::load_strategies(env).iter() {
        if left == 0 {
            break;
        }
        let held = credited_assets(env, &strategy.address, allowance);
        let cap = total_after
            .checked_mul(strategy.cap_bps as i128)
            .and_then(|v| v.checked_div(BPS))
            .ok_or(RwaError::ArithmeticOverflow)?;
        let room = cap.saturating_sub(held);
        if room <= 0 {
            continue;
        }
        let take = if room < left { room } else { left };
        push_to(env, &strategy.address, take)?;
        left -= take;
    }
    if left > 0 {
        Err(RwaError::CapExceeded)
    } else {
        Ok(())
    }
}

fn pull(env: &Env, need: i128) -> Result<(), RwaError> {
    let allowance = yield_allowance(env);
    let surplus = RwaStorage::surplus(env);
    let mut left = need.saturating_sub(surplus);
    for strategy in RwaStorage::load_strategies(env).iter() {
        if left <= 0 {
            break;
        }
        let available = credited_assets(env, &strategy.address, allowance);
        if available <= 0 {
            continue;
        }
        let take = if available < left { available } else { left };
        if let Some(received) = pull_from(env, &strategy.address, take)? {
            left = left.saturating_sub(received);
        }
    }
    if left > 0 {
        return Err(RwaError::InsufficientBalance);
    }
    // Whatever is left over, from before or from rounding up, is still the
    // depositors'.
    RwaStorage::set_surplus(env, left.saturating_neg());
    Ok(())
}

/// Reject a strategy bound to another vault or holding another token. Comparing
/// token addresses also rules out a decimals mismatch. The views are optional
/// in the strategy interface, so a strategy without them is not rejected.
pub fn require_binding(env: &Env, strategy: &Address, stake_token: &Address) -> Result<(), RwaError> {
    let client = StrategyBindingClient::new(env, strategy);
    let wrong_vault =
        matches!(client.try_vault(), Ok(Ok(vault)) if vault != env.current_contract_address());
    let wrong_token = matches!(client.try_token(), Ok(Ok(token)) if token != *stake_token);
    if wrong_vault || wrong_token {
        return Err(RwaError::StrategyBindingMismatch);
    }
    Ok(())
}

pub fn require_known(list: &Vec<StrategyRecord>, strategy: &Address) -> Result<(), RwaError> {
    for record in list.iter() {
        if record.address == *strategy {
            return Ok(());
        }
    }
    Err(RwaError::UnknownStrategy)
}

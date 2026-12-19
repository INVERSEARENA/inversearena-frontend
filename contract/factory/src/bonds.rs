//! Creator bond tiers (#1971).
//!
//! A creator deposits a bond in the factory's bond token. The bond decides
//! how many pools they may have active at once: the highest tier whose
//! `min_bond` the bond reaches. With no tiers configured, every creator keeps
//! the flat `max_active_pools` limit.
//!
//! Withdrawing is two steps. `request_unbond` moves part of the bond out of
//! the active amount at once, so it stops counting toward a tier, and the
//! tokens are released by `withdraw_unbonded` after the unbonding delay. A
//! creator cannot unbond below the tier their current active pools need.

use crate::storage::{DataKey, FactoryStorage, PERSISTENT_TTL_EXTEND_TO, PERSISTENT_TTL_THRESHOLD};
use crate::types::{BondConfig, BondTier, CreatorBond, FactoryError};
use soroban_sdk::{Address, Env, Vec, symbol_short, token};

/// Upper bound on configured tiers, so the lookup stays cheap.
pub const MAX_BOND_TIERS: u32 = 10;

/// Longest unbonding delay the admin may set: 90 days.
pub const MAX_UNBONDING_DELAY_SECONDS: u64 = 90 * 24 * 60 * 60;

fn get<V: soroban_sdk::TryFromVal<Env, soroban_sdk::Val>>(env: &Env, key: &DataKey) -> Option<V> {
    let value = env.storage().persistent().get(key);
    if value.is_some() {
        env.storage()
            .persistent()
            .extend_ttl(key, PERSISTENT_TTL_THRESHOLD, PERSISTENT_TTL_EXTEND_TO);
    }
    value
}

fn set<V: soroban_sdk::IntoVal<Env, soroban_sdk::Val>>(env: &Env, key: &DataKey, value: &V) {
    env.storage().persistent().set(key, value);
    env.storage()
        .persistent()
        .extend_ttl(key, PERSISTENT_TTL_THRESHOLD, PERSISTENT_TTL_EXTEND_TO);
}

pub fn load_config(env: &Env) -> Option<BondConfig> {
    get(env, &DataKey::BondConfig)
}

pub fn load_bond(env: &Env, creator: &Address) -> CreatorBond {
    get(env, &DataKey::CreatorBond(creator.clone())).unwrap_or(CreatorBond {
        amount: 0,
        unbonding_amount: 0,
        unlock_at: 0,
    })
}

fn save_bond(env: &Env, creator: &Address, bond: &CreatorBond) {
    let key = DataKey::CreatorBond(creator.clone());
    if bond.amount == 0 && bond.unbonding_amount == 0 {
        env.storage().persistent().remove(&key);
    } else {
        set(env, &key, bond);
    }
}

/// Tiers must rise strictly in `min_bond`, never lower the pool limit, and
/// start from a positive bond. An empty list turns tiers off.
pub fn set_config(
    env: &Env,
    token: Address,
    tiers: Vec<BondTier>,
    unbonding_delay: u64,
) -> Result<(), FactoryError> {
    if tiers.len() > MAX_BOND_TIERS || unbonding_delay > MAX_UNBONDING_DELAY_SECONDS {
        return Err(FactoryError::InvalidBondConfig);
    }
    let mut previous: Option<BondTier> = None;
    for tier in tiers.iter() {
        if tier.min_bond <= 0 || tier.max_active_pools == 0 {
            return Err(FactoryError::InvalidBondConfig);
        }
        if let Some(prev) = &previous {
            if tier.min_bond <= prev.min_bond || tier.max_active_pools < prev.max_active_pools {
                return Err(FactoryError::InvalidBondConfig);
            }
        }
        previous = Some(tier);
    }
    // Bonds already held are in the current token; switching it would strand them.
    if let Some(current) = load_config(env) {
        if current.token != token && FactoryStorage::load_bonded_total(env) != 0 {
            return Err(FactoryError::InvalidBondConfig);
        }
    }
    let config = BondConfig {
        token,
        tiers,
        unbonding_delay,
    };
    set(env, &DataKey::BondConfig, &config);
    env.events().publish((symbol_short!("BOND_CFG"),), config);
    Ok(())
}

fn limit_for(config: &BondConfig, bonded: i128) -> u32 {
    let mut limit = 0;
    for tier in config.tiers.iter() {
        if bonded >= tier.min_bond {
            limit = tier.max_active_pools;
        }
    }
    limit
}

/// How many pools `creator` may have active, from their bond tier when tiers
/// are configured. Never more than the global `max_active_pools`.
pub fn pool_limit(env: &Env, creator: &Address) -> u32 {
    let global = FactoryStorage::load_max_active_pools(env);
    match load_config(env) {
        Some(config) if !config.tiers.is_empty() => {
            limit_for(&config, load_bond(env, creator).amount).min(global)
        }
        _ => global,
    }
}

pub fn deposit(env: &Env, creator: &Address, amount: i128) -> Result<CreatorBond, FactoryError> {
    if amount <= 0 {
        return Err(FactoryError::InvalidStakeAmount);
    }
    let config = load_config(env).ok_or(FactoryError::BondsDisabled)?;
    token::TokenClient::new(env, &config.token).transfer(
        creator,
        &env.current_contract_address(),
        &amount,
    );
    let mut bond = load_bond(env, creator);
    bond.amount = bond
        .amount
        .checked_add(amount)
        .ok_or(FactoryError::ArithmeticOverflow)?;
    save_bond(env, creator, &bond);
    FactoryStorage::adjust_bonded_total(env, amount)?;
    env.events()
        .publish((symbol_short!("BOND_DEP"), creator.clone()), (amount, bond.amount));
    Ok(bond)
}

pub fn request_unbond(
    env: &Env,
    creator: &Address,
    amount: i128,
) -> Result<CreatorBond, FactoryError> {
    let config = load_config(env).ok_or(FactoryError::BondsDisabled)?;
    let mut bond = load_bond(env, creator);
    if amount <= 0 || amount > bond.amount {
        return Err(FactoryError::InvalidStakeAmount);
    }
    let remaining = bond.amount - amount;
    if !config.tiers.is_empty() {
        let active = FactoryStorage::load_active_pool_count(env, creator);
        if limit_for(&config, remaining) < active {
            return Err(FactoryError::BondInUse);
        }
    }
    bond.amount = remaining;
    bond.unbonding_amount = bond
        .unbonding_amount
        .checked_add(amount)
        .ok_or(FactoryError::ArithmeticOverflow)?;
    // A new request restarts the delay for everything still unbonding.
    bond.unlock_at = env.ledger().timestamp().saturating_add(config.unbonding_delay);
    save_bond(env, creator, &bond);
    env.events().publish(
        (symbol_short!("BOND_UNB"), creator.clone()),
        (amount, bond.unlock_at),
    );
    Ok(bond)
}

pub fn withdraw_unbonded(env: &Env, creator: &Address) -> Result<i128, FactoryError> {
    let config = load_config(env).ok_or(FactoryError::BondsDisabled)?;
    let mut bond = load_bond(env, creator);
    if bond.unbonding_amount == 0 {
        return Err(FactoryError::InvalidStakeAmount);
    }
    if env.ledger().timestamp() < bond.unlock_at {
        return Err(FactoryError::BondLocked);
    }
    let amount = bond.unbonding_amount;
    bond.unbonding_amount = 0;
    bond.unlock_at = 0;
    save_bond(env, creator, &bond);
    FactoryStorage::adjust_bonded_total(env, -amount)?;
    token::TokenClient::new(env, &config.token).transfer(
        &env.current_contract_address(),
        creator,
        &amount,
    );
    env.events()
        .publish((symbol_short!("BOND_WD"), creator.clone()), amount);
    Ok(amount)
}

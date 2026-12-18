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

pub(crate) fn fund_yield_reserve(env: Env, from: Address, amount: i128) -> Result<(), RwaError> {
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


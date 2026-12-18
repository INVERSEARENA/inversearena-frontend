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

/// Factory whose `is_approved_vault` gates `add_strategy` (#1848).
pub(crate) fn set_factory(env: Env, factory: Address) -> Result<(), RwaError> {
    let config = RwaStorage::load_config(&env)?;
    config.admin.require_auth();
    RwaStorage::set_factory(&env, &factory);
    Ok(())
}

/// Propose a new admin. The current admin must authorize the proposal.
/// The proposed admin must call `accept_admin` to complete the transfer.
pub(crate) fn propose_admin(env: Env, new_admin: Address) -> Result<(), RwaError> {
    RwaStorage::require_current_storage_version(&env)?;
    let config = RwaStorage::load_config(&env)?;
    config.admin.require_auth();
    RwaStorage::save_pending_admin(&env, &PendingAdmin { new_admin });
    Ok(())
}

/// Accept a pending admin transfer. Only the proposed admin may call this.
pub(crate) fn accept_admin(env: Env) -> Result<(), RwaError> {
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

pub(crate) fn upgrade(env: Env, new_wasm_hash: soroban_sdk::BytesN<32>) -> Result<(), RwaError> {
    RwaStorage::require_current_storage_version(&env)?;
    let config = RwaStorage::load_config(&env)?;
    config.admin.require_auth();
    env.deployer()
        .update_current_contract_wasm(new_wasm_hash.clone());
    env.events()
        .publish((soroban_sdk::symbol_short!("upgrade"),), new_wasm_hash);
    Ok(())
}


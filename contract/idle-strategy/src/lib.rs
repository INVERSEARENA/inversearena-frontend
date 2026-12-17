//! Reference yield source (#1848). It holds the stake token and does not
//! invest it. The adapter (the "vault") is the only address that may deposit
//! or withdraw.
//!
//! # Binding (#1882)
//!
//! The vault and token are fixed once, by the admin, and never change:
//!
//! 1. `__constructor(admin)` runs inside the deployment transaction and records
//!    who may initialize the instance.
//! 2. `initialize(admin, vault, token)` requires that same admin's signature.
//!
//! A third party watching the ledger therefore cannot initialize an instance
//! between the two steps, and no deposit can influence who the vault is.
#![no_std]

use soroban_sdk::{
    Address, Env, Symbol, contract, contracterror, contractimpl, symbol_short, token,
};

/// Idle strategy ABI version. Bump when a public function signature changes.
const CONTRACT_VERSION: u32 = 1;
/// Layout version of the instance storage below.
const CURRENT_STORAGE_VERSION: u32 = 1;

const ADMIN_KEY: Symbol = symbol_short!("admin");
const VAULT_KEY: Symbol = symbol_short!("vault");
const TOKEN_KEY: Symbol = symbol_short!("token");
const STORAGE_VERSION_KEY: Symbol = symbol_short!("st_ver");

// Same TTL policy as the other contracts (see DATA_MODEL.md).
const INSTANCE_TTL_THRESHOLD: u32 = 518_400;
const INSTANCE_TTL_EXTEND_TO: u32 = 6_307_200;

#[contracterror]
#[derive(Copy, Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
#[repr(u32)]
pub enum StrategyError {
    /// `initialize` has not been called yet.
    NotInitialized = 1,
    /// The vault and token are already bound.
    AlreadyInitialized = 2,
    /// `initialize` was called with an admin other than the one bound at deployment.
    Unauthorized = 3,
    /// `deposit` was called by an address other than the bound vault.
    NotVault = 4,
    /// The amount was zero or negative.
    InvalidAmount = 5,
}

#[contract]
pub struct IdleStrategy;

#[contractimpl]
impl IdleStrategy {
    /// Runs in the deployment transaction: records the only address that may
    /// call `initialize`.
    pub fn __constructor(env: Env, admin: Address) {
        env.storage().instance().set(&ADMIN_KEY, &admin);
    }

    /// Bind the strategy to its vault and token. Callable once, by the admin
    /// recorded at deployment.
    pub fn initialize(
        env: Env,
        admin: Address,
        vault: Address,
        token: Address,
    ) -> Result<(), StrategyError> {
        admin.require_auth();
        let storage = env.storage().instance();
        if storage.has(&VAULT_KEY) {
            return Err(StrategyError::AlreadyInitialized);
        }
        if storage.get::<_, Address>(&ADMIN_KEY) != Some(admin.clone()) {
            return Err(StrategyError::Unauthorized);
        }
        storage.set(&VAULT_KEY, &vault);
        storage.set(&TOKEN_KEY, &token);
        storage.set(&STORAGE_VERSION_KEY, &CURRENT_STORAGE_VERSION);
        Self::extend_ttl(&env);
        env.events()
            .publish((symbol_short!("INIT"),), (admin, vault, token));
        Ok(())
    }

    /// Pull `amount` from `from`, which must be the bound vault.
    pub fn deposit(env: Env, from: Address, amount: i128) -> Result<(), StrategyError> {
        if from != Self::load(&env, &VAULT_KEY)? {
            return Err(StrategyError::NotVault);
        }
        from.require_auth();
        if amount <= 0 {
            return Err(StrategyError::InvalidAmount);
        }
        let token = Self::load(&env, &TOKEN_KEY)?;
        token::TokenClient::new(&env, &token).transfer(
            &from,
            &env.current_contract_address(),
            &amount,
        );
        Ok(())
    }

    /// Send `amount` to `to`. Only the bound vault may authorize this.
    pub fn withdraw(env: Env, to: Address, amount: i128) -> Result<i128, StrategyError> {
        Self::load(&env, &VAULT_KEY)?.require_auth();
        if amount <= 0 {
            return Err(StrategyError::InvalidAmount);
        }
        let token = Self::load(&env, &TOKEN_KEY)?;
        token::TokenClient::new(&env, &token).transfer(
            &env.current_contract_address(),
            &to,
            &amount,
        );
        Ok(amount)
    }

    /// Balance of the stake token held here.
    pub fn total_assets(env: Env) -> Result<i128, StrategyError> {
        let token = Self::load(&env, &TOKEN_KEY)?;
        Ok(token::TokenClient::new(&env, &token).balance(&env.current_contract_address()))
    }

    /// The only address that may deposit and withdraw.
    pub fn vault(env: Env) -> Result<Address, StrategyError> {
        Self::load(&env, &VAULT_KEY)
    }

    /// The stake token this strategy holds.
    pub fn token(env: Env) -> Result<Address, StrategyError> {
        Self::load(&env, &TOKEN_KEY)
    }

    /// The admin recorded at deployment. It has no power after `initialize`.
    pub fn admin(env: Env) -> Result<Address, StrategyError> {
        Self::load(&env, &ADMIN_KEY)
    }

    /// Return the contract ABI version.
    pub fn version(_env: Env) -> u32 {
        CONTRACT_VERSION
    }

    /// Return the storage layout version, or 0 before `initialize`.
    pub fn storage_version(env: Env) -> u32 {
        env.storage()
            .instance()
            .get(&STORAGE_VERSION_KEY)
            .unwrap_or(0)
    }

    fn load(env: &Env, key: &Symbol) -> Result<Address, StrategyError> {
        let value = env
            .storage()
            .instance()
            .get(key)
            .ok_or(StrategyError::NotInitialized)?;
        Self::extend_ttl(env);
        Ok(value)
    }

    fn extend_ttl(env: &Env) {
        env.storage()
            .instance()
            .extend_ttl(INSTANCE_TTL_THRESHOLD, INSTANCE_TTL_EXTEND_TO);
    }
}

#[cfg(test)]
mod tests;

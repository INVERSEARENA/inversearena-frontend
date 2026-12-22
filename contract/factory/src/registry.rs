use crate::storage::FactoryStorage;
use crate::types::{FactoryError, RegistryEntry, RegistryKind, RegistryState};
use soroban_sdk::{Address, Env, Symbol};

pub(crate) fn lifecycle_of(
    env: &Env,
    kind: &RegistryKind,
    address: &Address,
) -> RegistryEntry {
    FactoryStorage::load_lifecycle(env, kind, address).unwrap_or(RegistryEntry {
        state: RegistryState::Active,
        effective_ledger: 0,
        reason: Symbol::new(env, "legacy"),
    })
}

pub(crate) fn require_active(
    env: &Env,
    kind: &RegistryKind,
    address: &Address,
) -> Result<(), FactoryError> {
    if lifecycle_of(env, kind, address).state != RegistryState::Active {
        return Err(FactoryError::DeprecatedIntegration);
    }
    Ok(())
}

pub(crate) fn require_no_liabilities(
    env: &Env,
    kind: &RegistryKind,
    address: &Address,
) -> Result<(), FactoryError> {
    if FactoryStorage::live_use(env, kind, address) != 0
        || FactoryStorage::has_untracked_live_pools(env)
    {
        return Err(FactoryError::OutstandingLiabilities);
    }
    Ok(())
}

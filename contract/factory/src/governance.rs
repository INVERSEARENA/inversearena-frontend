use crate::storage::FactoryStorage;
use crate::types::FactoryError;
use soroban_sdk::{Address, Env};

pub(crate) fn require_admin(env: &Env) -> Result<Address, FactoryError> {
    let admin = FactoryStorage::load_admin(env)?;
    admin.require_auth();
    Ok(admin)
}

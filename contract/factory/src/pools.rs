use crate::storage::FactoryStorage;
use crate::types::FactoryError;
use soroban_sdk::{Address, Env, token};

pub(crate) const MIN_STAKE_REFERENCE_DECIMALS: u32 = 7;

pub(crate) fn collect_creator_stake(
    env: &Env,
    host: &Address,
    stake_token: &Address,
    amount: i128,
) {
    token::TokenClient::new(env, stake_token)
        .transfer(host, &env.current_contract_address(), &amount);
}

pub(crate) fn normalize_min_stake(
    env: &Env,
    stake_token: &Address,
    min_stake: i128,
) -> Result<i128, FactoryError> {
    let decimals = token::TokenClient::new(env, stake_token).decimals();
    match decimals.cmp(&MIN_STAKE_REFERENCE_DECIMALS) {
        core::cmp::Ordering::Equal => Ok(min_stake),
        core::cmp::Ordering::Greater => {
            let scale = 10i128.checked_pow(decimals - MIN_STAKE_REFERENCE_DECIMALS)
                .ok_or(FactoryError::ArithmeticOverflow)?;
            min_stake.checked_mul(scale).ok_or(FactoryError::ArithmeticOverflow)
        }
        core::cmp::Ordering::Less => {
            let scale = 10i128.checked_pow(MIN_STAKE_REFERENCE_DECIMALS - decimals)
                .ok_or(FactoryError::ArithmeticOverflow)?;
            Ok(min_stake / scale + i128::from(min_stake % scale != 0))
        }
    }
}

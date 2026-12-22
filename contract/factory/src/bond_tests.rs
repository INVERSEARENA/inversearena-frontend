//! Creator bond tiers (#1971).

use crate::storage::{DataKey, FactoryStorage};
use crate::types::{BondTier, FactoryError};
use crate::{FactoryContract, FactoryContractClient};
use soroban_sdk::testutils::{Address as _, Ledger as _};
use soroban_sdk::{Address, Env, token, vec};

const DELAY: u64 = 7 * 24 * 60 * 60;

struct Setup {
    env: Env,
    client: FactoryContractClient<'static>,
    token: token::Client<'static>,
    creator: Address,
}

fn setup() -> Setup {
    let env = Env::default();
    env.mock_all_auths();
    let contract_id = env.register(FactoryContract, ());
    let client = FactoryContractClient::new(&env, &contract_id);
    let admin = Address::generate(&env);
    client.initialize(&admin, &100);
    client.set_max_active_pools(&10);

    let sac = env.register_stellar_asset_contract_v2(admin.clone());
    let creator = Address::generate(&env);
    token::StellarAssetClient::new(&env, &sac.address()).mint(&creator, &10_000);
    let token = token::Client::new(&env, &sac.address());

    client.set_bond_config(
        &sac.address(),
        &vec![
            &env,
            BondTier { min_bond: 100, max_active_pools: 1 },
            BondTier { min_bond: 500, max_active_pools: 3 },
            BondTier { min_bond: 2_000, max_active_pools: 20 },
        ],
        &DELAY,
    );
    Setup { env, client, token, creator }
}

fn set_active(s: &Setup, count: u32) {
    s.env.as_contract(&s.client.address, || {
        FactoryStorage::save_active_pool_count(&s.env, &s.creator, count);
    });
}

#[test]
fn limit_follows_bond_tier_and_global_cap() {
    let s = setup();
    assert_eq!(s.client.get_creator_pool_limit(&s.creator), 0);
    s.client.deposit_bond(&s.creator, &100);
    assert_eq!(s.client.get_creator_pool_limit(&s.creator), 1);
    s.client.deposit_bond(&s.creator, &450);
    assert_eq!(s.client.get_creator_pool_limit(&s.creator), 3);
    s.client.deposit_bond(&s.creator, &5_000);
    // The top tier allows 20, but the global limit of 10 still applies.
    assert_eq!(s.client.get_creator_pool_limit(&s.creator), 10);
    assert_eq!(s.token.balance(&s.client.address), 5_550);
}

#[test]
fn without_tiers_everyone_keeps_the_flat_limit() {
    let s = setup();
    s.client.set_bond_config(&s.token.address, &vec![&s.env], &DELAY);
    assert_eq!(s.client.get_creator_pool_limit(&s.creator), 10);
}

#[test]
fn unbond_waits_for_the_delay() {
    let s = setup();
    s.client.deposit_bond(&s.creator, &600);
    let bond = s.client.request_unbond(&s.creator, &200);
    assert_eq!(bond.amount, 400);
    assert_eq!(bond.unbonding_amount, 200);
    // Unbonding funds stop counting toward the tier at once.
    assert_eq!(s.client.get_creator_pool_limit(&s.creator), 1);

    assert_eq!(
        s.client.try_withdraw_unbonded(&s.creator),
        Err(Ok(FactoryError::BondLocked))
    );
    s.env.ledger().with_mut(|l| l.timestamp += DELAY);
    assert_eq!(s.client.withdraw_unbonded(&s.creator), 200);
    assert_eq!(s.token.balance(&s.creator), 10_000 - 400);
    assert_eq!(s.client.get_bond(&s.creator).unbonding_amount, 0);
}

#[test]
fn cannot_unbond_below_what_active_pools_need() {
    let s = setup();
    s.client.deposit_bond(&s.creator, &500);
    set_active(&s, 2);
    assert_eq!(
        s.client.try_request_unbond(&s.creator, &1),
        Err(Ok(FactoryError::BondInUse))
    );
    set_active(&s, 1);
    s.client.request_unbond(&s.creator, &400);
    assert_eq!(s.client.get_bond(&s.creator).amount, 100);
}

#[test]
fn unbond_rejects_bad_amounts() {
    let s = setup();
    s.client.deposit_bond(&s.creator, &100);
    assert_eq!(
        s.client.try_request_unbond(&s.creator, &101),
        Err(Ok(FactoryError::InvalidStakeAmount))
    );
    assert_eq!(
        s.client.try_request_unbond(&s.creator, &0),
        Err(Ok(FactoryError::InvalidStakeAmount))
    );
    assert_eq!(
        s.client.try_withdraw_unbonded(&s.creator),
        Err(Ok(FactoryError::InvalidStakeAmount))
    );
}

#[test]
fn bond_record_is_removed_once_empty() {
    let s = setup();
    s.client.deposit_bond(&s.creator, &100);
    s.client.request_unbond(&s.creator, &100);
    s.env.ledger().with_mut(|l| l.timestamp += DELAY);
    s.client.withdraw_unbonded(&s.creator);
    let has = s.env.as_contract(&s.client.address, || {
        s.env
            .storage()
            .persistent()
            .has(&DataKey::CreatorBond(s.creator.clone()))
    });
    assert!(!has);
}

#[test]
fn rejects_badly_ordered_tiers() {
    let s = setup();
    let bad = [
        vec![&s.env, BondTier { min_bond: 500, max_active_pools: 2 }, BondTier { min_bond: 100, max_active_pools: 3 }],
        vec![&s.env, BondTier { min_bond: 100, max_active_pools: 3 }, BondTier { min_bond: 500, max_active_pools: 2 }],
        vec![&s.env, BondTier { min_bond: 0, max_active_pools: 1 }],
        vec![&s.env, BondTier { min_bond: 100, max_active_pools: 0 }],
    ];
    for tiers in bad {
        assert_eq!(
            s.client.try_set_bond_config(&s.token.address, &tiers, &DELAY),
            Err(Ok(FactoryError::InvalidBondConfig))
        );
    }
    let empty = vec![&s.env];
    assert_eq!(
        s.client.try_set_bond_config(&s.token.address, &empty, &(91 * 24 * 60 * 60)),
        Err(Ok(FactoryError::InvalidBondConfig))
    );
}

#[test]
fn bond_token_cannot_change_while_bonds_are_held() {
    let s = setup();
    s.client.deposit_bond(&s.creator, &100);
    let other = Address::generate(&s.env);
    assert_eq!(
        s.client.try_set_bond_config(&other, &vec![&s.env], &DELAY),
        Err(Ok(FactoryError::InvalidBondConfig))
    );
}

#[test]
fn deposit_needs_a_configured_bond_token() {
    let env = Env::default();
    env.mock_all_auths();
    let contract_id = env.register(FactoryContract, ());
    let client = FactoryContractClient::new(&env, &contract_id);
    client.initialize(&Address::generate(&env), &100);
    let creator = Address::generate(&env);
    assert_eq!(
        client.try_deposit_bond(&creator, &100),
        Err(Ok(FactoryError::BondsDisabled))
    );
    assert_eq!(client.get_creator_pool_limit(&creator), 10);
}

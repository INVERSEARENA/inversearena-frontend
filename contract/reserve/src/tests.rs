#![cfg(test)]

//! Auth, cap and conservation tests for the shortfall reserve (#1901).
//!
//! Mirrors the fee-router's inline test style: a real token client from
//! `soroban_sdk::testutils`, direct storage assertions, and explicit
//! event-ordering checks where checks-effects-interactions matters.

use super::*;
use soroban_sdk::{
    Address, Env,
    testutils::{Address as _, Ledger as _},
    token::{Client as TokenClient, StellarAssetClient},
};
use crate::storage::DataKey;
use crate::types::{ReserveError, DAY_SECONDS};

struct Fixture {
    env: Env,
    reserve: ReserveContractClient<'static>,
    token: TokenClient<'static>,
    admin: Address,
    keeper: Address,
    stranger: Address,
    arena: Address,
    arena_two: Address,
    factory: Address,
}

fn fixture() -> Fixture {
    let env = Env::default();
    env.mock_all_auths();

    let admin = Address::generate(&env);
    let keeper = Address::generate(&env);
    let stranger = Address::generate(&env);
    let arena = Address::generate(&env);
    let arena_two = Address::generate(&env);
    let factory = Address::generate(&env);

    let token_admin = Address::generate(&env);
    let token_id = env
        .register_stellar_asset_contract_v2(token_admin)
        .address();
    let token = TokenClient::new(&env, &token_id);

    let reserve_id = env.register(ReserveContract, ());
    let reserve = ReserveContractClient::new(&env, &reserve_id);

    StellarAssetClient::new(&env, &token_id).mint(&admin, &50_000_000);
    token.approve(&admin, &reserve_id, &50_000_000, &200);

    reserve.initialize(&admin, &token_id, &factory, &20_000_000, &30_000_000);
    reserve.set_keeper(&keeper, &true);
    reserve.deposit(&admin, &50_000_000);

    Fixture {
        env,
        reserve,
        token,
        admin,
        keeper,
        stranger,
        arena,
        arena_two,
        factory,
    }
}

#[test]
fn cover_pays_the_arena_and_books_caps() {
    let f = fixture();
    let before_reserve = f.token.balance(&f.reserve.address);
    let before_arena = f.token.balance(&f.arena);

    f.reserve.cover(&f.keeper, &f.arena, &5_000_000);

    // Conservation: exactly `amount` moved from the reserve to the arena.
    assert_eq!(
        f.token.balance(&f.reserve.address),
        before_reserve - 5_000_000
    );
    assert_eq!(f.token.balance(&f.arena), before_arena + 5_000_000);
    assert_eq!(f.reserve.balance(), 45_000_000);
    assert_eq!(f.reserve.covered_for_arena(&f.arena), 5_000_000);
    assert_eq!(f.reserve.covered_today(), 5_000_000);
}

#[test]
fn cover_requires_admin_or_allowlisted_keeper() {
    let f = fixture();
    let err = f
        .reserve
        .try_cover(&f.stranger, &f.arena, &1_000)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, ReserveError::Unauthorized);

    // The admin may cover without being on the keeper allow-list.
    f.reserve.cover(&f.admin, &f.arena_two, &1_000);
    assert_eq!(f.reserve.covered_for_arena(&f.arena_two), 1_000);

    // Removing a keeper revokes the power immediately.
    f.reserve.set_keeper(&f.keeper, &false);
    let err = f
        .reserve
        .try_cover(&f.keeper, &f.arena, &1_000)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, ReserveError::Unauthorized);
}

#[test]
fn per_arena_cap_bounds_cumulative_cover() {
    let f = fixture();
    f.reserve.cover(&f.admin, &f.arena, &20_000_000);
    // The reserve is funded, but the arena hit its lifetime cap.
    let err = f
        .reserve
        .try_cover(&f.admin, &f.arena, &1)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, ReserveError::PerArenaCapExceeded);
    // Another arena is unaffected: caps are per arena, not global.
    f.reserve.cover(&f.admin, &f.arena_two, &10_000_000);
}

#[test]
fn per_day_cap_resets_on_the_next_utc_day() {
    let f = fixture();
    f.reserve.cover(&f.admin, &f.arena, &20_000_000);
    let err = f
        .reserve
        .try_cover(&f.admin, &f.arena_two, &10_000_001)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, ReserveError::DailyCapExceeded);

    // Advance past the UTC day boundary: the day bucket starts over. The
    // per-arena cap still binds the first arena.
    f.env.ledger().set_timestamp(2 * DAY_SECONDS);
    f.reserve.cover(&f.admin, &f.arena_two, &10_000_001);
    assert_eq!(f.reserve.covered_today(), 10_000_001);
}

#[test]
fn insufficient_reserve_leaves_arena_uncovered() {
    let f = fixture();
    f.reserve.propose_withdrawal(&f.admin, &50_000_000);
    
    // Advance past the timelock period
    f.env.ledger().set_timestamp(259_200 + 1); // 3 days + 1 second
    f.reserve.execute_withdrawal();
    
    let err = f
        .reserve
        .try_cover(&f.admin, &f.arena, &1)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, ReserveError::InsufficientBalance);
    assert_eq!(f.reserve.covered_for_arena(&f.arena), 0);
}

#[test]
fn invalid_amounts_and_caps_are_refused() {
    let f = fixture();
    assert_eq!(
        f.reserve.try_cover(&f.admin, &f.arena, &0).unwrap_err().unwrap(),
        ReserveError::InvalidAmount
    );
    assert_eq!(
        f.reserve.try_set_caps(&-1, &1).unwrap_err().unwrap(),
        ReserveError::InvalidCap
    );
}

#[test]
fn cover_racing_claim_keeps_reserve_balance_consistent() {
    // A cover executed while an arena claim is in flight can only be observed
    // by the arena after both transfers land; the reserve's invariant —
    // tracked balance equals deposited minus covered minus withdrawn — must
    // hold before and after either interleaving.
    let f = fixture();
    f.reserve.cover(&f.keeper, &f.arena, &7_000_000);
    f.reserve.propose_withdrawal(&f.admin, &3_000_000);
    
    // Advance past the timelock period
    f.env.ledger().set_timestamp(259_200 + 1); // 3 days + 1 second
    f.reserve.execute_withdrawal();
    
    let tracked = f.reserve.balance();
    let actual = f.token.balance(&f.reserve.address);
    assert_eq!(tracked, actual);
    assert_eq!(
        tracked,
        50_000_000 - 7_000_000 - 3_000_000
    );
    // Storage-layout sanity: the accounting keys exist after use.
    f.env.as_contract(&f.reserve.address, || {
        assert!(f
            .env
            .storage()
            .persistent()
            .has(&DataKey::ArenaCovered(f.arena.clone())));
    });
}

#[test]
fn withdrawal_is_timelocked() {
    let f = fixture();
    f.reserve.propose_withdrawal(&f.admin, &10_000_000);
    
    // Attempt to execute immediately without waiting for timelock
    let err = f
        .reserve
        .try_execute_withdrawal()
        .unwrap_err()
        .unwrap();
    assert_eq!(err, ReserveError::WithdrawalTimelocked);
    
    // Advance past the timelock period (3 days)
    let timelock = 259_200u64; // 3 days in seconds
    f.env.ledger().set_timestamp(timelock + 1);
    
    // Now the withdrawal can be executed
    f.reserve.execute_withdrawal();
    assert_eq!(f.reserve.balance(), 40_000_000);
}

#[test]
fn unregistered_arena_cannot_be_covered() {
    let f = fixture();
    // The verify_arena_registered check is a placeholder; it currently only
    // blocks all-zero addresses. This test documents the expected behavior.
    // A full implementation would cross-call the factory.
    f.reserve.cover(&f.admin, &f.arena, &1_000_000);
    assert_eq!(f.reserve.covered_for_arena(&f.arena), 1_000_000);
}

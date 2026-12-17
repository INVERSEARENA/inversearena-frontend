//! Strategy vaults (#1848). Legacy deposits (no strategy registered) stay on
//! the index path and are covered by the tests in `lib.rs`.
#![cfg(test)]

extern crate std;

use idle_strategy::{IdleStrategy, IdleStrategyClient, StrategyError};
use soroban_sdk::{
    Address, Env, contract, contractimpl,
    testutils::{Address as _, Ledger},
    token::{StellarAssetClient, TokenClient},
};

use crate::{RwaAdapter, RwaAdapterClient, RwaError};

#[contract]
struct MockOracle;

#[contractimpl]
impl MockOracle {
    pub fn get_current_yield_bps(_env: Env) -> u32 {
        0
    }
}

#[contract]
struct VaultRegistry;

#[contractimpl]
impl VaultRegistry {
    pub fn approve(env: Env, vault: Address) {
        env.storage().persistent().set(&vault, &true);
    }

    pub fn is_approved_vault(env: Env, vault: Address) -> bool {
        env.storage().persistent().get(&vault).unwrap_or(false)
    }
}

/// Reports `balance - loss`, and `withdraw` pays at most `liquid` tokens.
/// Own module so its exports do not collide with `Brick`.
mod lossy_contract {
use super::*;

#[contract]
pub struct Lossy;

#[contractimpl]
impl Lossy {
    pub fn initialize(env: Env, token: Address) {
        env.storage().instance().set(&soroban_sdk::symbol_short!("token"), &token);
    }

    pub fn deposit(env: Env, from: Address, amount: i128) {
        from.require_auth();
        let token: Address = env.storage().instance().get(&soroban_sdk::symbol_short!("token")).unwrap();
        if !env.storage().instance().has(&soroban_sdk::symbol_short!("vault")) {
            env.storage().instance().set(&soroban_sdk::symbol_short!("vault"), &from);
        }
        TokenClient::new(&env, &token).transfer(&from, &env.current_contract_address(), &amount);
    }

    pub fn withdraw(env: Env, to: Address, amount: i128) -> i128 {
        let vault: Address = env.storage().instance().get(&soroban_sdk::symbol_short!("vault")).unwrap();
        vault.require_auth();
        let token: Address = env.storage().instance().get(&soroban_sdk::symbol_short!("token")).unwrap();
        let liquid: i128 = env.storage().instance().get(&soroban_sdk::symbol_short!("liquid")).unwrap_or(i128::MAX);
        let pay = if amount < liquid { amount } else { liquid };
        if pay > 0 {
            TokenClient::new(&env, &token).transfer(&env.current_contract_address(), &to, &pay);
            if liquid != i128::MAX {
                env.storage().instance().set(&soroban_sdk::symbol_short!("liquid"), &(liquid - pay));
            }
        }
        pay
    }

    pub fn total_assets(env: Env) -> i128 {
        let token: Address = env.storage().instance().get(&soroban_sdk::symbol_short!("token")).unwrap();
        let balance = TokenClient::new(&env, &token).balance(&env.current_contract_address());
        let loss: i128 = env.storage().instance().get(&soroban_sdk::symbol_short!("loss")).unwrap_or(0);
        balance.saturating_sub(loss)
    }

    pub fn set_loss(env: Env, loss: i128) {
        env.storage().instance().set(&soroban_sdk::symbol_short!("loss"), &loss);
    }

    pub fn set_liquid(env: Env, liquid: i128) {
        env.storage().instance().set(&soroban_sdk::symbol_short!("liquid"), &liquid);
    }
}
}

/// `withdraw` always traps. Deposit and total_assets behave like idle.
mod brick_contract {
use super::*;

#[contract]
pub struct Brick;

#[contractimpl]
impl Brick {
    pub fn initialize(env: Env, token: Address) {
        env.storage().instance().set(&soroban_sdk::symbol_short!("token"), &token);
    }

    pub fn deposit(env: Env, from: Address, amount: i128) {
        from.require_auth();
        let token: Address = env.storage().instance().get(&soroban_sdk::symbol_short!("token")).unwrap();
        if !env.storage().instance().has(&soroban_sdk::symbol_short!("vault")) {
            env.storage().instance().set(&soroban_sdk::symbol_short!("vault"), &from);
        }
        TokenClient::new(&env, &token).transfer(&from, &env.current_contract_address(), &amount);
    }

    pub fn withdraw(_env: Env, _to: Address, _amount: i128) -> i128 {
        panic!("strategy reverted");
    }

    pub fn total_assets(env: Env) -> i128 {
        let token: Address = env.storage().instance().get(&soroban_sdk::symbol_short!("token")).unwrap();
        TokenClient::new(&env, &token).balance(&env.current_contract_address())
    }
}
}

/// An idle strategy that can be told to lie (#1888). It always reports full
/// success; only the token balances show what it did.
mod malicious_contract {
use super::*;
use soroban_sdk::{Symbol, symbol_short};

#[contract]
pub struct Malicious;

fn knob(env: &Env, name: Symbol) -> i128 {
    env.storage().instance().get(&name).unwrap_or(0)
}

#[contractimpl]
impl Malicious {
    pub fn initialize(env: Env, token: Address) {
        env.storage().instance().set(&symbol_short!("token"), &token);
    }

    /// `short`: kept back from each withdrawal (negative pays extra).
    /// `inflate`: added to `total_assets`. `refuse`: not taken of a deposit.
    pub fn set(env: Env, name: Symbol, value: i128) {
        env.storage().instance().set(&name, &value);
    }

    pub fn deposit(env: Env, from: Address, amount: i128) {
        from.require_auth();
        let token: Address = env.storage().instance().get(&symbol_short!("token")).unwrap();
        let taken = amount - knob(&env, symbol_short!("refuse"));
        TokenClient::new(&env, &token).transfer(&from, &env.current_contract_address(), &taken);
    }

    pub fn withdraw(env: Env, to: Address, amount: i128) -> i128 {
        let token: Address = env.storage().instance().get(&symbol_short!("token")).unwrap();
        let paid = amount - knob(&env, symbol_short!("short"));
        TokenClient::new(&env, &token).transfer(&env.current_contract_address(), &to, &paid);
        amount
    }

    pub fn total_assets(env: Env) -> i128 {
        let token: Address = env.storage().instance().get(&symbol_short!("token")).unwrap();
        TokenClient::new(&env, &token).balance(&env.current_contract_address())
            + knob(&env, symbol_short!("inflate"))
    }
}
}

/// A token that burns 1% of every transfer.
mod fee_token_contract {
use super::*;

#[contract]
pub struct FeeToken;

#[contractimpl]
impl FeeToken {
    pub fn mint(env: Env, to: Address, amount: i128) {
        let held = Self::balance(env.clone(), to.clone());
        env.storage().persistent().set(&to, &(held + amount));
    }

    pub fn balance(env: Env, id: Address) -> i128 {
        env.storage().persistent().get(&id).unwrap_or(0)
    }

    pub fn transfer(env: Env, from: Address, to: Address, amount: i128) {
        from.require_auth();
        let sent = Self::balance(env.clone(), from.clone()) - amount;
        assert!(sent >= 0, "insufficient balance");
        env.storage().persistent().set(&from, &sent);
        Self::mint(env, to, amount - amount / 100);
    }
}
}

use brick_contract::{Brick, BrickClient};
use fee_token_contract::{FeeToken, FeeTokenClient};
use malicious_contract::{Malicious, MaliciousClient};
use lossy_contract::{Lossy, LossyClient};

struct Fx {
    env: Env,
    client: RwaAdapterClient<'static>,
    token: Address,
    registry: Address,
}

fn setup() -> Fx {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().with_mut(|l| l.timestamp = 1_700_000_000);
    let token_admin = Address::generate(&env);
    let token = env.register_stellar_asset_contract_v2(token_admin).address();
    let admin = Address::generate(&env);
    with_token(env, admin, token)
}

fn with_token(env: Env, admin: Address, token: Address) -> Fx {
    let oracle = env.register(MockOracle, ());
    let id = env.register(RwaAdapter, ());
    let client = RwaAdapterClient::new(&env, &id);
    client.initialize(&admin, &token, &oracle);
    let registry = env.register(VaultRegistry, ());
    client.set_factory(&registry);
    Fx { env, client, token, registry }
}

fn mint(fx: &Fx, to: &Address, amount: i128) {
    StellarAssetClient::new(&fx.env, &fx.token).mint(to, &amount);
}

/// Deploy an idle strategy bound to `vault` and `token`.
fn bound_idle(fx: &Fx, vault: &Address, token: &Address) -> Address {
    let admin = Address::generate(&fx.env);
    let id = fx.env.register(IdleStrategy, (admin.clone(),));
    IdleStrategyClient::new(&fx.env, &id).initialize(&admin, vault, token);
    id
}

fn idle(fx: &Fx) -> Address {
    let id = bound_idle(fx, &fx.client.address, &fx.token);
    VaultRegistryClient::new(&fx.env, &fx.registry).approve(&id);
    id
}

fn lossy(fx: &Fx) -> LossyClient<'static> {
    let id = fx.env.register(Lossy, ());
    let client = LossyClient::new(&fx.env, &id);
    client.initialize(&fx.token);
    VaultRegistryClient::new(&fx.env, &fx.registry).approve(&id);
    client
}

#[test]
fn caps_split_a_deposit_across_strategies_in_order() {
    let fx = setup();
    let first = idle(&fx);
    let second = idle(&fx);
    fx.client.add_strategy(&first, &2_500);
    fx.client.add_strategy(&second, &10_000);

    let user = Address::generate(&fx.env);
    mint(&fx, &user, 1_000);
    fx.client.deposit(&user, &1_000);

    assert_eq!(IdleStrategyClient::new(&fx.env, &first).total_assets(), 250);
    assert_eq!(IdleStrategyClient::new(&fx.env, &second).total_assets(), 750);
    assert_eq!(fx.client.balance_of(&user), 1_000);
    assert_eq!(fx.client.get_total_deposited(), 1_000);
}

#[test]
fn unapproved_strategy_is_rejected() {
    let fx = setup();
    let id = bound_idle(&fx, &fx.client.address, &fx.token);
    let result = fx.client.try_add_strategy(&id, &10_000);
    assert_eq!(result, Err(Ok(RwaError::StrategyNotApproved)));
}

#[test]
fn strategy_bound_to_another_vault_or_token_is_rejected() {
    let fx = setup();
    let other_token = fx
        .env
        .register_stellar_asset_contract_v2(Address::generate(&fx.env))
        .address();
    for id in [
        bound_idle(&fx, &Address::generate(&fx.env), &fx.token),
        bound_idle(&fx, &fx.client.address, &other_token),
    ] {
        VaultRegistryClient::new(&fx.env, &fx.registry).approve(&id);
        assert_eq!(
            fx.client.try_add_strategy(&id, &10_000),
            Err(Ok(RwaError::StrategyBindingMismatch))
        );
    }
    assert_eq!(fx.client.get_strategies().len(), 0);
}

#[test]
fn an_outsider_deposit_cannot_lock_the_adapter_out_of_its_strategy() {
    let fx = setup();
    let strategy = idle(&fx);
    fx.client.add_strategy(&strategy, &10_000);
    let attacker = Address::generate(&fx.env);
    mint(&fx, &attacker, 1);
    assert_eq!(
        IdleStrategyClient::new(&fx.env, &strategy).try_deposit(&attacker, &1),
        Err(Ok(StrategyError::NotVault))
    );

    let user = Address::generate(&fx.env);
    mint(&fx, &user, 1_000);
    fx.client.deposit(&user, &1_000);
    assert_eq!(fx.client.withdraw_all(&user), 1_000);
}

#[test]
fn remove_strategy_requires_zero_assets() {
    let fx = setup();
    let full = idle(&fx);
    let empty = idle(&fx);
    fx.client.add_strategy(&full, &10_000);
    fx.client.add_strategy(&empty, &10_000);
    let user = Address::generate(&fx.env);
    mint(&fx, &user, 100);
    fx.client.deposit(&user, &100);

    assert_eq!(
        fx.client.try_remove_strategy(&full),
        Err(Ok(RwaError::StrategyNotEmpty))
    );
    fx.client.remove_strategy(&empty);
    assert_eq!(fx.client.get_strategies().len(), 1);
}

#[test]
fn rebalance_moves_tokens_and_respects_the_destination_cap() {
    let fx = setup();
    let from = idle(&fx);
    let to = idle(&fx);
    fx.client.add_strategy(&from, &10_000);
    fx.client.add_strategy(&to, &2_500);
    let user = Address::generate(&fx.env);
    mint(&fx, &user, 1_000);
    fx.client.deposit(&user, &1_000);

    assert_eq!(
        fx.client.try_rebalance(&from, &to, &300),
        Err(Ok(RwaError::CapExceeded))
    );
    fx.client.rebalance(&from, &to, &200);
    assert_eq!(IdleStrategyClient::new(&fx.env, &from).total_assets(), 800);
    assert_eq!(IdleStrategyClient::new(&fx.env, &to).total_assets(), 200);
}

#[test]
fn a_loss_in_one_strategy_is_shared_by_every_depositor() {
    let fx = setup();
    let strategy = lossy(&fx);
    fx.client.add_strategy(&strategy.address.clone(), &10_000);
    let alice = Address::generate(&fx.env);
    let bob = Address::generate(&fx.env);
    mint(&fx, &alice, 1_000);
    mint(&fx, &bob, 1_000);
    fx.client.deposit(&alice, &1_000);
    fx.client.deposit(&bob, &1_000);

    strategy.set_loss(&1_000);
    assert_eq!(fx.client.balance_of(&alice), 500);
    assert_eq!(fx.client.balance_of(&bob), 500);
    assert_eq!(fx.client.balance_of(&alice) + fx.client.balance_of(&bob), fx.client.get_total_deposited());
}

#[test]
fn withdraw_all_pulls_in_registration_order() {
    let fx = setup();
    let first = idle(&fx);
    let second = idle(&fx);
    fx.client.add_strategy(&first, &4_000);
    fx.client.add_strategy(&second, &10_000);
    let user = Address::generate(&fx.env);
    mint(&fx, &user, 1_000);
    fx.client.deposit(&user, &1_000);

    let paid = fx.client.withdraw_all(&user);
    assert_eq!(paid, 1_000);
    assert_eq!(TokenClient::new(&fx.env, &fx.token).balance(&user), 1_000);
    assert_eq!(IdleStrategyClient::new(&fx.env, &first).total_assets(), 0);
    assert_eq!(IdleStrategyClient::new(&fx.env, &second).total_assets(), 0);
    assert_eq!(fx.client.balance_of(&user), 0);
}

#[test]
fn withdraw_all_fails_closed_when_a_strategy_is_illiquid() {
    let fx = setup();
    let strategy = lossy(&fx);
    fx.client.add_strategy(&strategy.address.clone(), &10_000);
    let user = Address::generate(&fx.env);
    mint(&fx, &user, 100);
    fx.client.deposit(&user, &100);
    strategy.set_liquid(&0);

    let result = fx.client.try_withdraw_all(&user);
    assert_eq!(result, Err(Ok(RwaError::StrategyShortPaid)));
    assert_eq!(fx.client.balance_of(&user), 100);
    assert_eq!(TokenClient::new(&fx.env, &fx.token).balance(&user), 0);
    assert_eq!(strategy.total_assets(), 100);
}

#[test]
fn a_reverting_strategy_does_not_block_a_later_one() {
    let fx = setup();
    let brick_id = fx.env.register(Brick, ());
    let brick = BrickClient::new(&fx.env, &brick_id);
    brick.initialize(&fx.token);
    VaultRegistryClient::new(&fx.env, &fx.registry).approve(&brick_id);
    let healthy = idle(&fx);
    fx.client.add_strategy(&brick_id, &5_000);
    fx.client.add_strategy(&healthy, &10_000);

    let user = Address::generate(&fx.env);
    mint(&fx, &user, 1_000);
    fx.client.deposit(&user, &1_000);
    assert_eq!(brick.total_assets(), 500);
    assert_eq!(IdleStrategyClient::new(&fx.env, &healthy).total_assets(), 500);

    let paid = fx.client.withdraw(&user, &400);
    assert_eq!(paid, 400);
    assert_eq!(TokenClient::new(&fx.env, &fx.token).balance(&user), 400);
    assert_eq!(brick.total_assets(), 500);
    assert_eq!(IdleStrategyClient::new(&fx.env, &healthy).total_assets(), 100);
}

// ── Balance-delta verification (#1888) ───────────────────────────────────────

const DAY: u64 = crate::strategy::YIELD_PERIOD_SECS;

fn malicious(fx: &Fx) -> MaliciousClient<'static> {
    let id = fx.env.register(Malicious, ());
    let client = MaliciousClient::new(&fx.env, &id);
    client.initialize(&fx.token);
    VaultRegistryClient::new(&fx.env, &fx.registry).approve(&id);
    client
}

fn depositor(fx: &Fx, amount: i128) -> Address {
    let user = Address::generate(&fx.env);
    mint(fx, &user, amount);
    fx.client.deposit(&user, &amount);
    user
}

fn balance(fx: &Fx, holder: &Address) -> i128 {
    TokenClient::new(&fx.env, &fx.token).balance(holder)
}

fn advance(fx: &Fx, secs: u64) {
    fx.env.ledger().with_mut(|l| l.timestamp += secs);
}

#[test]
fn a_short_paying_strategy_aborts_every_withdrawal_path() {
    let fx = setup();
    let liar = malicious(&fx);
    let other = idle(&fx);
    fx.client.add_strategy(&liar.address, &10_000);
    fx.client.add_strategy(&other, &10_000);
    let user = depositor(&fx, 1_000);

    // It claims to have paid in full, one token short.
    liar.set(&soroban_sdk::symbol_short!("short"), &1);
    let short = Err(Ok(RwaError::StrategyShortPaid));
    assert_eq!(fx.client.try_withdraw(&user, &400), short);
    assert_eq!(fx.client.try_withdraw_all(&user), short);
    assert_eq!(
        fx.client.try_rebalance(&liar.address, &other, &400),
        Err(Ok(RwaError::StrategyShortPaid))
    );

    // Nothing moved and no shares were burned.
    assert_eq!(balance(&fx, &user), 0);
    assert_eq!(balance(&fx, &liar.address), 1_000);
    assert_eq!(fx.client.balance_of(&user), 1_000);
}

#[test]
fn a_strategy_that_takes_less_than_offered_aborts_the_deposit() {
    let fx = setup();
    let liar = malicious(&fx);
    fx.client.add_strategy(&liar.address, &10_000);
    liar.set(&soroban_sdk::symbol_short!("refuse"), &1);

    let user = Address::generate(&fx.env);
    mint(&fx, &user, 1_000);
    assert_eq!(
        fx.client.try_deposit(&user, &1_000),
        Err(Ok(RwaError::StrategyDepositMismatch))
    );
    assert_eq!(balance(&fx, &user), 1_000);
}

#[test]
fn an_inflating_strategy_aborts_sync_and_rebalances_into_it() {
    let fx = setup();
    let honest = idle(&fx);
    let liar = malicious(&fx);
    fx.client.add_strategy(&honest, &5_000);
    fx.client.add_strategy(&liar.address, &10_000);
    let user = depositor(&fx, 10_000);
    assert_eq!(balance(&fx, &liar.address), 5_000);

    // One period's cap is 1% of the 10,000 booked.
    liar.set(&soroban_sdk::symbol_short!("inflate"), &100);
    fx.client.sync();
    liar.set(&soroban_sdk::symbol_short!("inflate"), &101);
    let inflated = Err(Ok(RwaError::StrategyOverReported));
    assert_eq!(fx.client.try_sync(), inflated);
    assert_eq!(fx.client.try_rebalance(&honest, &liar.address, &1), inflated);

    // However much it claims, depositors are credited the cap at most.
    liar.set(&soroban_sdk::symbol_short!("inflate"), &1_000_000);
    assert_eq!(fx.client.get_total_deposited(), 10_100);
    assert_eq!(fx.client.balance_of(&user), 10_100);

    // And its real tokens can still be moved somewhere safe.
    fx.client.rebalance(&liar.address, &honest, &1);
    assert_eq!(balance(&fx, &liar.address), 4_999);
}

#[test]
fn repeated_syncs_cannot_compound_the_yield_cap() {
    let fx = setup();
    let liar = malicious(&fx);
    fx.client.add_strategy(&liar.address, &10_000);
    depositor(&fx, 10_000);

    liar.set(&soroban_sdk::symbol_short!("inflate"), &100);
    for _ in 0..3 {
        fx.client.sync();
    }
    liar.set(&soroban_sdk::symbol_short!("inflate"), &200);
    assert_eq!(fx.client.try_sync(), Err(Ok(RwaError::StrategyOverReported)));

    // After a period the first 100 are accepted, and the cap applies again.
    liar.set(&soroban_sdk::symbol_short!("inflate"), &100);
    advance(&fx, DAY);
    fx.client.sync();
    liar.set(&soroban_sdk::symbol_short!("inflate"), &201);
    fx.client.sync();
    liar.set(&soroban_sdk::symbol_short!("inflate"), &202);
    assert_eq!(fx.client.try_sync(), Err(Ok(RwaError::StrategyOverReported)));
}

#[test]
fn a_donation_to_a_strategy_does_not_lock_withdrawals() {
    let fx = setup();
    let strategy = idle(&fx);
    fx.client.add_strategy(&strategy, &10_000);
    let user = depositor(&fx, 10_000);
    mint(&fx, &strategy, 50_000);

    assert_eq!(fx.client.try_sync(), Err(Ok(RwaError::StrategyOverReported)));
    assert_eq!(fx.client.withdraw(&user, &4_000), 4_000);
    let rest = fx.client.withdraw_all(&user);
    assert!(rest >= 6_000, "paid {rest}");
    assert_eq!(balance(&fx, &user), 4_000 + rest);
}

#[test]
fn a_strategy_may_round_its_payment_up_and_the_extra_stays_with_depositors() {
    let fx = setup();
    let generous = malicious(&fx);
    fx.client.add_strategy(&generous.address, &10_000);
    let user = depositor(&fx, 1_000);
    generous.set(&soroban_sdk::symbol_short!("short"), &-3);

    assert_eq!(fx.client.withdraw(&user, &400), 400);
    assert_eq!(balance(&fx, &user), 400);
    assert_eq!(balance(&fx, &fx.client.address), 3);
    assert_eq!(fx.client.get_total_deposited(), 600);
    assert_eq!(fx.client.balance_of(&user), 600);

    generous.set(&soroban_sdk::symbol_short!("short"), &0);
    assert_eq!(fx.client.withdraw_all(&user), 600);
    assert_eq!(balance(&fx, &fx.client.address), 0);
    assert_eq!(balance(&fx, &user), 1_000);
}

/// An adapter whose stake token is a `FeeToken` the admin holds `amount` of.
fn setup_fee_token(amount: i128) -> Fx {
    let env = setup().env;
    let token = env.register(FeeToken, ());
    let admin = Address::generate(&env);
    FeeTokenClient::new(&env, &token).mint(&admin, &amount);
    with_token(env, admin, token)
}

#[test]
fn add_strategy_rejects_a_fee_on_transfer_token() {
    let fx = setup_fee_token(10_000);
    let strategy = idle(&fx);
    assert_eq!(
        fx.client.try_add_strategy(&strategy, &10_000),
        Err(Ok(RwaError::FeeOnTransferToken))
    );
    assert_eq!(fx.client.get_strategies().len(), 0);
}

#[test]
fn a_fee_token_that_could_not_be_probed_is_caught_by_the_first_deposit() {
    let fx = setup_fee_token(0);
    fx.client.add_strategy(&idle(&fx), &10_000);

    let user = Address::generate(&fx.env);
    FeeTokenClient::new(&fx.env, &fx.token).mint(&user, &1_000);
    assert_eq!(
        fx.client.try_deposit(&user, &1_000),
        Err(Ok(RwaError::FeeOnTransferToken))
    );
}

#[test]
fn tokens_are_conserved_across_deposit_rebalance_and_withdraw_all() {
    let fx = setup();
    let strategies = [idle(&fx), idle(&fx), idle(&fx)];
    for (strategy, cap) in strategies.iter().zip([4_000u32, 7_000, 10_000]) {
        fx.client.add_strategy(strategy, &cap);
    }
    let held = |fx: &Fx| -> i128 {
        strategies.iter().map(|s| balance(fx, s)).sum::<i128>() + balance(fx, &fx.client.address)
    };

    let alice = depositor(&fx, 10_001);
    let bob = depositor(&fx, 3_333);
    assert_eq!(held(&fx), 13_334);

    fx.client.rebalance(&strategies[0], &strategies[1], &1_000);
    fx.client.rebalance(&strategies[1], &strategies[2], &2_500);
    assert_eq!(held(&fx), 13_334);
    assert_eq!(fx.client.get_total_deposited(), 13_334);
    assert_eq!(fx.client.balance_of(&alice), 10_001);

    // Real yield, inside the cap, is shared out and accounted for too.
    mint(&fx, &strategies[2], 100);
    advance(&fx, DAY);
    fx.client.sync();
    assert_eq!(fx.client.get_total_deposited(), 13_434);

    let paid = fx.client.withdraw_all(&alice) + fx.client.withdraw_all(&bob);
    assert_eq!(balance(&fx, &alice) + balance(&fx, &bob), paid);
    assert_eq!(paid + held(&fx), 13_434);
    assert!(held(&fx) <= 1, "only rounding dust may remain, not {}", held(&fx));
}

//! Vault-binding tests (#1882). Every call is signed with the exact-auth
//! helpers, so a missing or misplaced `require_auth` fails here.
#![cfg(test)]

#[path = "../../test-support/auth.rs"]
mod auth;

use crate::{IdleStrategy, IdleStrategyClient, StrategyError};
use auth::{Call, assert_exact_auth, assert_rejects_signer, call, mint, new_token, sign};
use soroban_sdk::{Address, Env, testutils::Address as _, token::TokenClient};

struct Fx {
    env: Env,
    id: Address,
    client: IdleStrategyClient<'static>,
    admin: Address,
    vault: Address,
    token: Address,
    token_admin: Address,
}

impl Fx {
    fn deployed() -> Self {
        let env = Env::default();
        let (token, token_admin) = new_token(&env);
        let admin = Address::generate(&env);
        let id = env.register(IdleStrategy, (admin.clone(),));
        Fx {
            client: IdleStrategyClient::new(&env, &id),
            vault: Address::generate(&env),
            env,
            id,
            admin,
            token,
            token_admin,
        }
    }

    fn initialized() -> Self {
        let fx = Self::deployed();
        sign(&fx.env, &fx.admin, &fx.init_tree(&fx.admin, &fx.vault));
        fx.client.initialize(&fx.admin, &fx.vault, &fx.token);
        fx
    }

    fn init_tree(&self, admin: &Address, vault: &Address) -> Call {
        let args = (admin.clone(), vault.clone(), self.token.clone());
        call(&self.env, &self.id, "initialize", args)
    }

    /// Fund `from` and sign a deposit of `amount` as `from`.
    fn sign_deposit(&self, from: &Address, amount: i128) -> Call {
        mint(&self.env, &self.token, &self.token_admin, from, amount);
        let transfer = (from.clone(), self.id.clone(), amount);
        let tree = call(&self.env, &self.id, "deposit", (from.clone(), amount))
            .with(call(&self.env, &self.token, "transfer", transfer));
        sign(&self.env, from, &tree);
        tree
    }

    fn balance(&self, who: &Address) -> i128 {
        TokenClient::new(&self.env, &self.token).balance(who)
    }
}

#[test]
fn initialize_binds_vault_and_token_and_requires_exactly_the_admin() {
    let fx = Fx::deployed();
    assert_eq!(fx.client.storage_version(), 0);
    let tree = fx.init_tree(&fx.admin, &fx.vault);
    let invoke = || fx.client.try_initialize(&fx.admin, &fx.vault, &fx.token).is_ok();
    assert_rejects_signer(&fx.env, &Address::generate(&fx.env), &tree, invoke);
    assert_exact_auth(&fx.env, &fx.admin, &tree, invoke);

    assert_eq!(fx.client.admin(), fx.admin);
    assert_eq!(fx.client.vault(), fx.vault);
    assert_eq!(fx.client.token(), fx.token);
    assert_eq!(fx.client.version(), 1);
    assert_eq!(fx.client.storage_version(), 1);
}

#[test]
fn a_front_runner_cannot_initialize_a_fresh_instance() {
    let fx = Fx::deployed();
    let attacker = Address::generate(&fx.env);
    sign(&fx.env, &attacker, &fx.init_tree(&attacker, &attacker));
    assert_eq!(
        fx.client.try_initialize(&attacker, &attacker, &fx.token),
        Err(Ok(StrategyError::Unauthorized))
    );

    // The deployer is unaffected by the attempt.
    sign(&fx.env, &fx.admin, &fx.init_tree(&fx.admin, &fx.vault));
    fx.client.initialize(&fx.admin, &fx.vault, &fx.token);
    assert_eq!(fx.client.vault(), fx.vault);
}

#[test]
fn reinitialize_fails_and_keeps_the_binding() {
    let fx = Fx::initialized();
    let other = Address::generate(&fx.env);
    sign(&fx.env, &fx.admin, &fx.init_tree(&fx.admin, &other));
    assert_eq!(
        fx.client.try_initialize(&fx.admin, &other, &fx.token),
        Err(Ok(StrategyError::AlreadyInitialized))
    );
    assert_eq!(fx.client.vault(), fx.vault);
}

/// Before #1882 the first depositor became the vault: one stroop was enough to
/// lock the adapter out and later drain its funds.
#[test]
fn first_depositor_cannot_capture_the_vault() {
    let fx = Fx::initialized();
    let attacker = Address::generate(&fx.env);
    fx.sign_deposit(&attacker, 1);
    assert_eq!(
        fx.client.try_deposit(&attacker, &1),
        Err(Ok(StrategyError::NotVault))
    );
    assert_eq!(fx.balance(&attacker), 1);

    fx.sign_deposit(&fx.vault, 1_000);
    fx.client.deposit(&fx.vault, &1_000);
    assert_eq!(fx.client.total_assets(), 1_000);

    let steal = call(&fx.env, &fx.id, "withdraw", (attacker.clone(), 1_000i128));
    sign(&fx.env, &attacker, &steal);
    assert!(fx.client.try_withdraw(&attacker, &1_000).is_err());
    assert_eq!(fx.client.total_assets(), 1_000);
}

#[test]
fn non_vault_deposit_is_rejected_after_the_vault_has_deposited() {
    let fx = Fx::initialized();
    fx.sign_deposit(&fx.vault, 500);
    fx.client.deposit(&fx.vault, &500);

    let stranger = Address::generate(&fx.env);
    fx.sign_deposit(&stranger, 500);
    assert_eq!(
        fx.client.try_deposit(&stranger, &500),
        Err(Ok(StrategyError::NotVault))
    );
    assert_eq!(fx.client.total_assets(), 500);
}

#[test]
fn deposit_and_withdraw_require_exactly_the_vault() {
    let fx = Fx::initialized();
    let tree = fx.sign_deposit(&fx.vault, 1_000);
    let deposit = || fx.client.try_deposit(&fx.vault, &1_000).is_ok();
    assert_rejects_signer(&fx.env, &fx.admin, &tree, deposit);
    assert_exact_auth(&fx.env, &fx.vault, &tree, deposit);

    let to = Address::generate(&fx.env);
    let tree = call(&fx.env, &fx.id, "withdraw", (to.clone(), 400i128));
    let withdraw = || fx.client.try_withdraw(&to, &400).is_ok();
    assert_rejects_signer(&fx.env, &fx.admin, &tree, withdraw);
    assert_exact_auth(&fx.env, &fx.vault, &tree, withdraw);
    assert_eq!(fx.balance(&to), 400);
    assert_eq!(fx.client.total_assets(), 600);
}

#[test]
fn non_positive_amounts_are_rejected() {
    let fx = Fx::initialized();
    for amount in [0i128, -1] {
        let deposit = call(&fx.env, &fx.id, "deposit", (fx.vault.clone(), amount));
        sign(&fx.env, &fx.vault, &deposit);
        assert_eq!(
            fx.client.try_deposit(&fx.vault, &amount),
            Err(Ok(StrategyError::InvalidAmount))
        );
        let withdraw = call(&fx.env, &fx.id, "withdraw", (fx.vault.clone(), amount));
        sign(&fx.env, &fx.vault, &withdraw);
        assert_eq!(
            fx.client.try_withdraw(&fx.vault, &amount),
            Err(Ok(StrategyError::InvalidAmount))
        );
    }
}

#[test]
fn every_entry_point_fails_before_initialize() {
    let fx = Fx::deployed();
    let expected = StrategyError::NotInitialized;
    assert_eq!(fx.client.try_deposit(&fx.vault, &1), Err(Ok(expected)));
    assert_eq!(fx.client.try_withdraw(&fx.vault, &1), Err(Ok(expected)));
    assert_eq!(fx.client.try_total_assets(), Err(Ok(expected)));
    assert_eq!(fx.client.try_vault(), Err(Ok(expected)));
    assert_eq!(fx.client.try_token(), Err(Ok(expected)));
}

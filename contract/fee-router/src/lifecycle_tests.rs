//! Upgrade, storage version and emergency pause (#1887).

#![cfg(test)]

use crate::auth_tests::auth::{call, mint, new_token, sign};
use crate::storage::{CURRENT_STORAGE_VERSION, DataKey, RouterStorage};
use crate::types::{FeeRouterError, MIN_FLUSH_AMOUNT, UPGRADE_TIMELOCK_SECS};
use crate::{FeeRouterContract, FeeRouterContractClient};
use soroban_sdk::{
    Address, BytesN, Env, IntoVal, Val, Vec,
    testutils::{Address as _, Ledger as _},
    token::TokenClient,
};

/// This crate's compiled WASM, so the upgrade tests replace real code. Build
/// it first: `cargo build --workspace --target wasm32v1-none --release`.
pub(crate) const WASM: &[u8] =
    include_bytes!("../../target/wasm32v1-none/release/inverse_fee_router.wasm");

struct Fx {
    env: Env,
    router: FeeRouterContractClient<'static>,
    admin: Address,
    treasury: Address,
    sender: Address,
}

impl Fx {
    /// The router, with the admin's signature on `fn_name(args)` and nothing else.
    fn as_admin(
        &self,
        fn_name: &'static str,
        args: impl IntoVal<Env, Vec<Val>>,
    ) -> &FeeRouterContractClient<'static> {
        sign(&self.env, &self.admin, &call(&self.env, &self.router.address, fn_name, args));
        &self.router
    }

    /// The router, with the sender's signature on a `receive_fees` call.
    fn as_sender(&self, token: &Address, amount: i128) -> &FeeRouterContractClient<'static> {
        let router = &self.router.address;
        let transfer = (self.sender.clone(), router.clone(), amount);
        let tree = call(&self.env, router, "receive_fees", (self.sender.clone(), token.clone(), amount))
            .with(call(&self.env, token, "transfer", transfer));
        sign(&self.env, &self.sender, &tree);
        &self.router
    }

    fn receive(&self, token: &Address, amount: i128) {
        self.as_sender(token, amount).receive_fees(&self.sender, token, &amount);
    }
}

/// A router that sends everything to the treasury, so no staking contract is
/// involved.
fn setup(register: impl Fn(&Env) -> Address) -> Fx {
    let env = Env::default();
    env.ledger().with_mut(|l| l.timestamp = 1_700_000_000);
    let router = FeeRouterContractClient::new(&env, &register(&env));
    let admin = Address::generate(&env);
    let treasury = Address::generate(&env);
    let staking = Address::generate(&env);
    let args = (admin.clone(), staking.clone(), treasury.clone(), 0u32);
    sign(&env, &admin, &call(&env, &router.address, "initialize", args));
    router.initialize(&admin, &staking, &treasury, &0);
    Fx {
        sender: Address::generate(&env),
        env,
        router,
        admin,
        treasury,
    }
}

fn native() -> Fx {
    setup(|env| env.register(FeeRouterContract, ()))
}

/// A new fee token, with `amount` minted to the sender.
fn funded_token(fx: &Fx, amount: i128) -> TokenClient<'static> {
    let (token, token_admin) = new_token(&fx.env);
    mint(&fx.env, &token, &token_admin, &fx.sender, amount);
    TokenClient::new(&fx.env, &token)
}

#[test]
fn pause_blocks_fees_and_flush_without_losing_either_side_s_tokens() {
    let fx = native();
    let token = funded_token(&fx, MIN_FLUSH_AMOUNT * 2);
    fx.receive(&token.address, MIN_FLUSH_AMOUNT);
    assert!(!fx.router.is_paused());

    fx.as_admin("pause", ()).pause();
    assert!(fx.router.is_paused());
    assert_eq!(fx.router.try_flush(&token.address), Err(Ok(FeeRouterError::Paused)));
    assert_eq!(
        fx.as_sender(&token.address, MIN_FLUSH_AMOUNT).try_receive_fees(&fx.sender, &token.address, &MIN_FLUSH_AMOUNT),
        Err(Ok(FeeRouterError::Paused))
    );
    // Fees pushed mid-pause never left the sender; earlier ones are intact.
    assert_eq!(token.balance(&fx.sender), MIN_FLUSH_AMOUNT);
    assert_eq!(token.balance(&fx.router.address), MIN_FLUSH_AMOUNT);
    assert_eq!(fx.router.accumulated_balance(&token.address), MIN_FLUSH_AMOUNT);

    fx.as_admin("unpause", ()).unpause();
    fx.receive(&token.address, MIN_FLUSH_AMOUNT);
    fx.router.flush(&token.address);
    assert_eq!(token.balance(&fx.treasury), MIN_FLUSH_AMOUNT * 2);
}

#[test]
fn upgrade_waits_for_the_timelock_and_the_proposed_hash() {
    let fx = native();
    let hash = fx.env.deployer().upload_contract_wasm(WASM);
    assert_eq!(fx.as_admin("upgrade", (hash.clone(),)).try_upgrade(&hash), Err(Ok(FeeRouterError::NoPendingUpgrade)));
    assert_eq!(fx.as_admin("cancel_upgrade", ()).try_cancel_upgrade(), Err(Ok(FeeRouterError::NoPendingUpgrade)));

    fx.as_admin("propose_upgrade", (hash.clone(),)).propose_upgrade(&hash);
    assert_eq!(fx.router.pending_upgrade().unwrap().wasm_hash, hash);
    fx.env.ledger().with_mut(|l| l.timestamp += UPGRADE_TIMELOCK_SECS - 1);
    assert_eq!(fx.as_admin("upgrade", (hash.clone(),)).try_upgrade(&hash), Err(Ok(FeeRouterError::UpgradeTimelockPending)));

    // Proposing again restarts the timelock.
    fx.as_admin("propose_upgrade", (hash.clone(),)).propose_upgrade(&hash);
    fx.env.ledger().with_mut(|l| l.timestamp += 1);
    assert_eq!(fx.as_admin("upgrade", (hash.clone(),)).try_upgrade(&hash), Err(Ok(FeeRouterError::UpgradeTimelockPending)));

    fx.env.ledger().with_mut(|l| l.timestamp += UPGRADE_TIMELOCK_SECS);
    let other = BytesN::from_array(&fx.env, &[7; 32]);
    assert_eq!(fx.as_admin("upgrade", (other.clone(),)).try_upgrade(&other), Err(Ok(FeeRouterError::UpgradeHashMismatch)));

    fx.as_admin("cancel_upgrade", ()).cancel_upgrade();
    assert_eq!(fx.router.pending_upgrade(), None);
    assert_eq!(fx.as_admin("upgrade", (hash.clone(),)).try_upgrade(&hash), Err(Ok(FeeRouterError::NoPendingUpgrade)));
}

#[test]
fn upgrade_while_paused_preserves_balances_and_configuration() {
    let fx = setup(|env| env.register(WASM, ()));
    let first = funded_token(&fx, MIN_FLUSH_AMOUNT);
    let second = funded_token(&fx, MIN_FLUSH_AMOUNT * 3);
    fx.receive(&first.address, MIN_FLUSH_AMOUNT);
    fx.receive(&second.address, MIN_FLUSH_AMOUNT * 3);

    fx.as_admin("pause", ()).pause();
    let hash = fx.env.deployer().upload_contract_wasm(WASM);
    fx.as_admin("propose_upgrade", (hash.clone(),)).propose_upgrade(&hash);
    fx.env.ledger().with_mut(|l| l.timestamp += UPGRADE_TIMELOCK_SECS);
    fx.as_admin("upgrade", (hash.clone(),)).upgrade(&hash);

    assert_eq!(fx.router.pending_upgrade(), None);
    assert!(fx.router.is_paused(), "an upgrade must not lift the pause");
    assert_eq!(fx.router.admin(), fx.admin);
    assert_eq!(fx.router.accumulated_balance(&first.address), MIN_FLUSH_AMOUNT);
    assert_eq!(fx.router.accumulated_balance(&second.address), MIN_FLUSH_AMOUNT * 3);

    fx.as_admin("unpause", ()).unpause();
    fx.router.flush(&first.address);
    fx.router.flush(&second.address);
    assert_eq!(first.balance(&fx.treasury), MIN_FLUSH_AMOUNT);
    assert_eq!(second.balance(&fx.treasury), MIN_FLUSH_AMOUNT * 3);
}

#[test]
fn an_outdated_layout_blocks_fund_flows_until_migrated() {
    let fx = native();
    let token = funded_token(&fx, MIN_FLUSH_AMOUNT * 2);
    fx.receive(&token.address, MIN_FLUSH_AMOUNT);
    assert_eq!(fx.router.storage_version(), CURRENT_STORAGE_VERSION);

    fx.env.as_contract(&fx.router.address, || {
        RouterStorage::save_storage_version(&fx.env, CURRENT_STORAGE_VERSION - 1);
    });
    let hash = BytesN::from_array(&fx.env, &[1; 32]);
    let pending = Err(Ok(FeeRouterError::MigrationPending));
    assert_eq!(fx.router.try_flush(&token.address), pending);
    assert_eq!(fx.as_sender(&token.address, 1).try_receive_fees(&fx.sender, &token.address, &1), pending);
    assert_eq!(fx.as_admin("propose_upgrade", (hash.clone(),)).try_propose_upgrade(&hash), pending);

    // Running it again changes nothing.
    for _ in 0..2 {
        let router = fx.as_admin("migrate", (fx.admin.clone(), 10u32));
        assert_eq!(router.migrate(&fx.admin, &10), CURRENT_STORAGE_VERSION);
    }
    fx.router.flush(&token.address);
    assert_eq!(token.balance(&fx.treasury), MIN_FLUSH_AMOUNT);
}

#[test]
fn a_router_from_before_versioning_reads_as_the_original_layout() {
    let fx = native();
    fx.env.as_contract(&fx.router.address, || {
        fx.env.storage().persistent().remove(&DataKey::StorageVersion);
    });
    assert_eq!(fx.router.storage_version(), 1);
    assert!(!fx.router.is_paused());
    assert_eq!(fx.router.pending_upgrade(), None);
}

//! Pushed refunds (#1924): authorization, idempotency against `claim_refund`,
//! and destinations that cannot receive the token.

#![cfg(test)]

extern crate std;

use super::*;
use ::factory::{FactoryContract, FactoryContractClient};
use ::oracle::{OracleContract, OracleContractClient};
use ::rwa_adapter::{RwaAdapter, RwaAdapterClient};
use soroban_sdk::{
    IntoVal,
    testutils::{Address as _, IssuerFlags, MockAuth, MockAuthInvoke},
    token::{StellarAssetClient, TokenClient},
    vec,
};

const FEE: i128 = 100;

struct Fx {
    env: Env,
    arena: ArenaContractClient<'static>,
    admin: Address,
    keeper: Address,
    token: TokenClient<'static>,
    asset: StellarAssetClient<'static>,
    players: Vec<Address>,
}

/// An arena holding `n` entry fees, cancelled and ready to refund.
fn cancelled(n: u32) -> Fx {
    let env = Env::default();
    env.mock_all_auths_allowing_non_root_auth();
    let admin = Address::generate(&env);
    let keeper = Address::generate(&env);

    let sac = env.register_stellar_asset_contract_v2(Address::generate(&env));
    sac.issuer().set_flag(IssuerFlags::RevocableFlag);
    let asset = StellarAssetClient::new(&env, &sac.address());

    let oracle = env.register(OracleContract, ());
    OracleContractClient::new(&env, &oracle).initialize(&admin, &0);
    let vault = env.register(RwaAdapter, ());
    RwaAdapterClient::new(&env, &vault).initialize(&admin, &sac.address(), &oracle);
    let factory = FactoryContractClient::new(&env, &env.register(FactoryContract, ()));
    factory.initialize(&admin, &FEE);
    factory.set_refund_keeper(&Some(keeper.clone()));

    let arena = ArenaContractClient::new(&env, &env.register(ArenaContract, ()));
    arena.initialize(
        &Address::generate(&env),
        &sac.address(),
        &vault,
        &FEE,
        &oracle,
        &factory.address,
        &1,
        &2,
        &10,
        &60,
    );
    let mut players = Vec::new(&env);
    for _ in 0..n {
        let player = Address::generate(&env);
        asset.mint(&player, &FEE);
        arena.join_arena(&player);
        players.push_back(player);
    }
    arena.cancel_arena();
    Fx { token: TokenClient::new(&env, &sac.address()), env, arena, admin, keeper, asset, players }
}

impl Fx {
    /// Call `refund_batch` with only `signer`'s signature present.
    fn push_as(&self, signer: &Address, caller: &Address) -> bool {
        self.env.mock_auths(&[MockAuth {
            address: signer,
            invoke: &MockAuthInvoke {
                contract: &self.arena.address,
                fn_name: "refund_batch",
                args: (caller.clone(), self.players.clone()).into_val(&self.env),
                sub_invokes: &[],
            },
        }]);
        matches!(self.arena.try_refund_batch(caller, &self.players), Ok(Ok(_)))
    }
}

#[test]
fn keeper_or_protocol_admin_can_push_and_nobody_else() {
    for by_admin in [false, true] {
        let fx = cancelled(2);
        let stranger = Address::generate(&fx.env);
        assert!(!fx.push_as(&stranger, &stranger));
        assert!(!fx.push_as(&stranger, &fx.keeper), "naming the keeper is not enough");
        let caller = if by_admin { fx.admin.clone() } else { fx.keeper.clone() };
        assert!(fx.push_as(&caller, &caller));
        for player in fx.players.iter() {
            assert_eq!(fx.token.balance(&player), FEE);
        }
        assert_eq!(fx.token.balance(&fx.arena.address), 0);
    }
}

#[test]
fn self_claim_and_batch_pay_exactly_once_in_either_order() {
    // Claim first: the batch skips that player.
    let fx = cancelled(3);
    let first = fx.players.get(0).unwrap();
    fx.arena.claim_refund(&first);
    assert_eq!(fx.arena.refund_batch(&fx.keeper, &fx.players), fx.players.slice(1..));
    assert_eq!(fx.token.balance(&first), FEE);

    // Batch first: the claim is refused, and so is a replayed batch.
    assert_eq!(
        fx.arena.try_claim_refund(&fx.players.get(1).unwrap()),
        Err(Ok(ArenaError::RefundAlreadyClaimed))
    );
    assert!(fx.arena.refund_batch(&fx.keeper, &fx.players).is_empty());
    for player in fx.players.iter() {
        assert_eq!(fx.token.balance(&player), FEE);
    }
    assert_eq!(fx.token.balance(&fx.arena.address), 0);
}

#[test]
fn duplicates_and_strangers_in_a_batch_are_ignored() {
    let fx = cancelled(2);
    let a = fx.players.get(0).unwrap();
    let stranger = Address::generate(&fx.env);
    let batch = vec![&fx.env, a.clone(), a.clone(), stranger.clone()];
    assert_eq!(fx.arena.refund_batch(&fx.keeper, &batch), vec![&fx.env, a.clone()]);
    assert_eq!(fx.token.balance(&a), FEE);
    assert_eq!(fx.token.balance(&stranger), 0);
}

#[test]
fn a_destination_that_cannot_receive_is_skipped_and_stays_claimable() {
    let fx = cancelled(3);
    let blocked = fx.players.get(1).unwrap();
    fx.asset.set_authorized(&blocked, &false);

    let paid = fx.arena.refund_batch(&fx.keeper, &fx.players);
    assert_eq!(paid.len(), 2);
    assert!(!paid.contains(&blocked));
    assert!(!fx.arena.get_player_status(&blocked).refund_claimed);
    assert_eq!(fx.token.balance(&fx.arena.address), FEE);

    fx.asset.set_authorized(&blocked, &true);
    fx.arena.claim_refund(&blocked);
    assert_eq!(fx.token.balance(&blocked), FEE);
}

#[test]
fn a_live_arena_refuses_the_batch() {
    let fx = cancelled(2);
    fx.env.as_contract(&fx.arena.address, || {
        let mut config = ArenaStorage::load_config(&fx.env).unwrap();
        config.state = GameState::Active;
        ArenaStorage::save_config(&fx.env, &config);
    });
    assert_eq!(
        fx.arena.try_refund_batch(&fx.keeper, &fx.players),
        Err(Ok(ArenaError::ArenaNotCancelled))
    );
}

#[test]
fn a_sponsored_refund_goes_to_the_sponsor() {
    let fx = cancelled(2);
    let player = fx.players.get(0).unwrap();
    let sponsor = Address::generate(&fx.env);
    fx.env.as_contract(&fx.arena.address, || {
        ArenaStorage::save_sponsor(&fx.env, &player, &sponsor);
    });
    fx.arena.refund_batch(&fx.keeper, &fx.players);
    assert_eq!(fx.token.balance(&sponsor), FEE);
    assert_eq!(fx.token.balance(&player), 0);
}

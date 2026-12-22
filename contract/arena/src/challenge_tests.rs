//! 1v1 challenges (#1925): escrow on creation, the allow-list, and refunds.

#![cfg(test)]

extern crate std;

use super::*;
use crate::types::Choice;
use ::factory::types::{FactoryError, PoolConfig};
use ::factory::{FactoryContract, FactoryContractClient};
use ::oracle::{OracleContract, OracleContractClient};
use ::rwa_adapter::{RwaAdapter, RwaAdapterClient};
use soroban_sdk::{
    testutils::{Address as _, Ledger as _},
    token::{StellarAssetClient, TokenClient},
};

const FEE: i128 = 100;
const LOBBY: u64 = 3_600;

struct Fx {
    env: Env,
    factory: FactoryContractClient<'static>,
    token: TokenClient<'static>,
    oracle: OracleContractClient<'static>,
    vault: Address,
    host: Address,
}

fn setup() -> Fx {
    let env = Env::default();
    env.cost_estimate().budget().reset_unlimited();
    env.mock_all_auths_allowing_non_root_auth();
    env.ledger().with_mut(|li| li.timestamp = 1_000);
    let admin = Address::generate(&env);
    let host = Address::generate(&env);
    let token = env
        .register_stellar_asset_contract_v2(Address::generate(&env))
        .address();
    let oracle = OracleContractClient::new(&env, &env.register(OracleContract, ()));
    oracle.initialize(&admin, &0);
    let vault = env.register(RwaAdapter, ());
    RwaAdapterClient::new(&env, &vault).initialize(&admin, &token, &oracle.address);
    let factory = FactoryContractClient::new(&env, &env.register(FactoryContract, ()));
    factory.initialize(&admin, &FEE);
    factory.add_supported_token(&token);
    factory.add_approved_vault(&vault);
    factory.add_approved_oracle(&oracle.address);
    factory.set_arena_wasm_hash(&env.deployer().upload_contract_wasm(crate::WASM));
    factory.set_challenge_host(&Some(host.clone()));
    Fx { token: TokenClient::new(&env, &token), env, factory, oracle, vault, host }
}

impl Fx {
    fn player(&self) -> Address {
        let player = Address::generate(&self.env);
        StellarAssetClient::new(&self.env, &self.token.address).mint(&player, &FEE);
        player
    }

    fn config(&self) -> PoolConfig {
        PoolConfig {
            stake_token: self.token.address.clone(),
            yield_vault: self.vault.clone(),
            entry_fee: FEE,
            oracle_contract: self.oracle.address.clone(),
            min_players: 2,
            max_players: 2,
            round_duration: 60,
            start_deadline: self.env.ledger().timestamp() + LOBBY,
            option_count: 2,
            extra_life_enabled: false,
        }
    }

    fn challenge(&self, from: &Address, to: Option<&Address>) -> ArenaContractClient<'static> {
        let hash = BytesN::from_array(&self.env, &[0; 32]);
        let arena = self.factory.create_challenge(from, &to.cloned(), &self.config(), &hash);
        ArenaContractClient::new(&self.env, &arena)
    }

    /// Play one round; a player whose choice is `None` never shows up.
    fn round(&self, arena: &ArenaContractClient, number: u32, picks: [(&Address, Option<Choice>); 2]) {
        let salt = BytesN::from_array(&self.env, &[7; 32]);
        arena.start_round(&60);
        for (player, choice) in picks {
            if let Some(choice) = choice {
                let hash = ArenaContract::compute_commitment(
                    &self.env, &arena.address, number, player, choice, &salt,
                );
                arena.submit_commitment(player, &hash);
            }
        }
        self.env.ledger().with_mut(|li| li.timestamp += 60);
        for (player, choice) in picks {
            if let Some(choice) = choice {
                arena.reveal_choice(player, &choice, &salt);
            }
        }
        self.oracle.set_yield_bps(&0);
        arena.resolve_round();
    }
}

#[test]
fn creation_escrows_the_stake_and_only_the_target_can_accept() {
    let fx = setup();
    let (a, b, stranger) = (fx.player(), fx.player(), fx.player());
    let arena = fx.challenge(&a, Some(&b));

    assert_eq!(fx.token.balance(&a), 0, "the stake is all the challenger pays");
    assert_eq!(arena.player_count(), 1);
    assert_eq!(arena.host(), fx.host, "neither player holds the host's powers");
    assert_eq!(arena.try_join_arena(&stranger), Err(Ok(ArenaError::NotInvited)));

    arena.join_arena(&b);
    assert_eq!(arena.player_count(), 2);
    assert_eq!(arena.try_join_arena(&stranger), Err(Ok(ArenaError::NotInvited)));
}

#[test]
fn an_open_link_seats_the_first_taker_only() {
    let fx = setup();
    let (a, b, c) = (fx.player(), fx.player(), fx.player());
    let arena = fx.challenge(&a, None);
    arena.join_arena(&b);
    assert_eq!(arena.try_join_arena(&c), Err(Ok(ArenaError::ArenaFull)));
}

#[test]
fn an_unaccepted_challenge_expires_and_refunds_the_challenger() {
    let fx = setup();
    let (a, b) = (fx.player(), fx.player());
    let arena = fx.challenge(&a, Some(&b));
    assert_eq!(fx.factory.get_active_pool_count(&a), 1);

    fx.env.ledger().with_mut(|li| li.timestamp += LOBBY);
    assert_eq!(arena.try_join_arena(&b), Err(Ok(ArenaError::StartDeadlinePassed)));
    arena.cancel_unstarted();
    assert_eq!(arena.game_state(), GameState::Cancelled);

    fx.factory.set_refund_keeper(&Some(fx.host.clone()));
    let players = soroban_sdk::vec![&fx.env, a.clone()];
    assert_eq!(arena.refund_batch(&fx.host, &players), players);
    assert_eq!(fx.token.balance(&a), FEE);
    assert_eq!(fx.factory.get_active_pool_count(&a), 0, "the slot is free again");
}

#[test]
fn a_no_show_loses_and_the_winner_takes_both_stakes() {
    let fx = setup();
    let (a, b) = (fx.player(), fx.player());
    let arena = fx.challenge(&a, Some(&b));
    arena.join_arena(&b);
    assert_eq!(arena.get_winner(), None);
    fx.round(&arena, 1, [(&a, Some(Choice::Heads)), (&b, None)]);
    assert_eq!(arena.get_winner(), Some(a.clone()));
    arena.claim(&a);
    assert_eq!(fx.token.balance(&a), 2 * FEE);
    assert_eq!(fx.factory.get_active_pool_count(&a), 0);
}

/// The minority rule has no minority between two players who both reveal, so
/// same or different picks, the round ties. The host ends a run of ties by
/// cancelling between rounds, which refunds both.
#[test]
fn tied_rounds_replay_and_the_host_can_end_them_with_a_full_refund() {
    let fx = setup();
    let (a, b) = (fx.player(), fx.player());
    let arena = fx.challenge(&a, Some(&b));
    arena.join_arena(&b);
    for number in 1..=5 {
        let other = if number % 2 == 0 { Choice::Tails } else { Choice::Heads };
        fx.round(&arena, number, [(&a, Some(Choice::Heads)), (&b, Some(other))]);
        assert_eq!(arena.game_state(), GameState::Open);
        assert_eq!(arena.get_round_result(&number).unwrap().survivors, 2);
    }
    arena.cancel_arena();
    for player in [&a, &b] {
        arena.claim_refund(player);
        assert_eq!(fx.token.balance(player), FEE);
    }
}

#[test]
fn malformed_challenges_are_refused() {
    let fx = setup();
    let a = fx.player();
    let hash = BytesN::from_array(&fx.env, &[0; 32]);
    let mut three = fx.config();
    three.max_players = 3;
    let refused = |to: &Option<Address>, config: &PoolConfig| {
        fx.factory.try_create_challenge(&a, to, config, &hash).unwrap_err().unwrap()
    };
    assert_eq!(refused(&None, &three), FactoryError::InvalidConfig);
    assert_eq!(refused(&Some(a.clone()), &fx.config()), FactoryError::InvalidConfig);
    fx.factory.set_challenge_host(&None);
    assert_eq!(refused(&None, &fx.config()), FactoryError::ChallengesDisabled);
    assert_eq!(fx.token.balance(&a), FEE);
}

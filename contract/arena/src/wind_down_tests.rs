//! Wind-down of live arenas when the registry disables a dependency (#1973).

#![cfg(test)]

extern crate std;

use super::*;
use ::factory::{FactoryContract, FactoryContractClient};
use soroban_sdk::{
    Address, Env, Symbol, contract, contractimpl,
    testutils::{Address as _, Ledger as _},
    token::{StellarAssetClient, TokenClient},
};

const ROUND_SECONDS: u64 = 60;
const ENTRY_FEE: i128 = 100;

#[contract]
struct MockVault;

#[contractimpl]
impl MockVault {
    pub fn deposit(_env: Env, _from: Address, _amount: i128) {}
    pub fn balance_of(_env: Env, _user: Address) -> i128 {
        0
    }
    pub fn withdraw(_env: Env, _user: Address, amount: i128) -> i128 {
        amount
    }
    pub fn withdraw_all(_env: Env, _user: Address) -> i128 {
        0
    }
}

/// A factory deployment that predates the registry lifecycle.
#[contract]
struct LegacyFactory;

#[contractimpl]
impl LegacyFactory {
    pub fn version(_env: Env) -> u32 {
        1
    }
}

struct Protocol {
    env: Env,
    factory: FactoryContractClient<'static>,
    arena: ArenaContractClient<'static>,
    token: Address,
    vault: Address,
    oracle: Address,
}

impl Protocol {
    fn new() -> Self {
        Self::with_factory(|env| {
            let id = env.register(FactoryContract, ());
            FactoryContractClient::new(env, &id).initialize(&Address::generate(env), &100);
            id
        })
    }

    fn with_factory(register: impl FnOnce(&Env) -> Address) -> Self {
        let env = Env::default();
        env.cost_estimate().budget().reset_unlimited();
        env.mock_all_auths_allowing_non_root_auth();
        let factory_id = register(&env);
        let token = env
            .register_stellar_asset_contract_v2(Address::generate(&env))
            .address();
        let vault = env.register(MockVault, ());
        let oracle = Address::generate(&env);
        let arena = ArenaContractClient::new(&env, &env.register(ArenaContract, ()));
        arena.initialize(
            &Address::generate(&env),
            &token,
            &vault,
            &ENTRY_FEE,
            &oracle,
            &factory_id,
            &1,
            &2,
            &10,
            &ROUND_SECONDS,
        );
        Protocol {
            factory: FactoryContractClient::new(&env, &factory_id),
            env,
            arena,
            token,
            vault,
            oracle,
        }
    }

    fn player(&self) -> Address {
        let player = Address::generate(&self.env);
        StellarAssetClient::new(&self.env, &self.token).mint(&player, &ENTRY_FEE);
        player
    }

    fn reason(&self) -> Symbol {
        Symbol::new(&self.env, "incident")
    }

    fn lobby_of_three(&self) -> [Address; 3] {
        let players = [self.player(), self.player(), self.player()];
        for player in &players {
            self.arena.join_arena(player);
        }
        players
    }

    fn assert_everyone_refunded(&self, players: &[Address]) {
        let token = TokenClient::new(&self.env, &self.token);
        for player in players {
            self.arena.claim_refund(player);
            assert_eq!(token.balance(player), ENTRY_FEE, "entry fee returned in full");
        }
        assert_eq!(token.balance(&self.arena.address), 0, "nothing left in the arena");
    }
}

#[test]
fn healthy_dependencies_reject_wind_down() {
    let protocol = Protocol::new();
    protocol.lobby_of_three();

    assert!(matches!(
        protocol.arena.try_wind_down(),
        Err(Ok(ArenaError::WindDownNotRequired))
    ));
    assert_eq!(protocol.arena.game_state(), GameState::Open);
}

#[test]
fn deprecation_alone_does_not_wind_down_or_block_play() {
    let protocol = Protocol::new();
    protocol
        .factory
        .deprecate_approved_vault(&protocol.vault, &protocol.reason());

    protocol.arena.join_arena(&protocol.player());
    assert!(matches!(
        protocol.arena.try_wind_down(),
        Err(Ok(ArenaError::WindDownNotRequired))
    ));
}

#[test]
fn each_disabled_dependency_blocks_join_and_start_round() {
    let disable: [fn(&Protocol); 3] = [
        |p| p.factory.remove_approved_vault(&p.vault),
        |p| p.factory.remove_approved_oracle(&p.oracle),
        |p| p.factory.remove_supported_token(&p.token),
    ];
    for disable in disable {
        let protocol = Protocol::new();
        protocol.arena.join_arena(&protocol.player());
        protocol.arena.join_arena(&protocol.player());

        disable(&protocol);

        assert!(matches!(
            protocol.arena.try_join_arena(&protocol.player()),
            Err(Ok(ArenaError::DependencyDisabled))
        ));
        assert!(matches!(
            protocol.arena.try_start_round(&ROUND_SECONDS),
            Err(Ok(ArenaError::DependencyDisabled))
        ));
    }
}

#[test]
fn wind_down_in_the_lobby_refunds_every_player() {
    let protocol = Protocol::new();
    let players = protocol.lobby_of_three();
    protocol.factory.remove_approved_vault(&protocol.vault);

    // Permissionless: no auth is configured for the caller.
    protocol.arena.wind_down();

    assert_eq!(protocol.arena.game_state(), GameState::Cancelled);
    protocol.assert_everyone_refunded(&players);
}

#[test]
fn wind_down_during_the_commit_phase_abandons_the_round() {
    let protocol = Protocol::new();
    let players = protocol.lobby_of_three();
    protocol.arena.start_round(&ROUND_SECONDS);
    protocol.factory.remove_approved_oracle(&protocol.oracle);

    protocol.arena.wind_down();

    assert_eq!(protocol.arena.game_state(), GameState::Cancelled);
    protocol.assert_everyone_refunded(&players);
}

#[test]
fn wind_down_during_the_reveal_phase_refunds_players_already_committed() {
    let protocol = Protocol::new();
    let players = protocol.lobby_of_three();
    protocol.arena.start_round(&ROUND_SECONDS);
    protocol.env.ledger().with_mut(|li| li.timestamp += ROUND_SECONDS);
    protocol.factory.remove_supported_token(&protocol.token);

    protocol.arena.wind_down();

    assert_eq!(protocol.arena.game_state(), GameState::Cancelled);
    protocol.assert_everyone_refunded(&players);
}

#[test]
fn wind_down_is_refused_once_the_arena_is_cancelled() {
    let protocol = Protocol::new();
    protocol.lobby_of_three();
    protocol.factory.remove_approved_vault(&protocol.vault);
    protocol.arena.wind_down();

    assert!(matches!(
        protocol.arena.try_wind_down(),
        Err(Ok(ArenaError::InvalidGameState))
    ));
}

#[test]
fn a_registry_revision_change_invalidates_the_cached_verdict() {
    let protocol = Protocol::new();
    protocol.arena.join_arena(&protocol.player());

    protocol.factory.remove_approved_vault(&protocol.vault);
    assert!(matches!(
        protocol.arena.try_join_arena(&protocol.player()),
        Err(Ok(ArenaError::DependencyDisabled))
    ));

    // Moving the entry out of `Disabled` bumps the revision, so the next
    // check re-reads the registry instead of replaying the old verdict.
    protocol
        .factory
        .deprecate_approved_vault(&protocol.vault, &protocol.reason());
    protocol.arena.join_arena(&protocol.player());
}

#[test]
fn a_factory_that_predates_the_lifecycle_never_blocks_the_arena() {
    let protocol = Protocol::with_factory(|env| env.register(LegacyFactory, ()));

    protocol.arena.join_arena(&protocol.player());
    assert!(matches!(
        protocol.arena.try_wind_down(),
        Err(Ok(ArenaError::WindDownNotRequired))
    ));
}

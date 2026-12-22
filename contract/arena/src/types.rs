use soroban_sdk::{Address, BytesN, contracterror, contracttype};
pub use crate::schedule::{EXPIRY_GRACE_SECONDS, Phase, RoundSchedule};

/// Schema-level limits for untrusted, size-variable inputs (#1455).
///
/// Every admin- or caller-supplied value that controls how much data is
/// stored or emitted must be checked against one of these before it is
/// persisted. See `contract/BOUNDS.md`.
///
/// Upper bound for `configure_leaderboard_limit`. The leaderboard is a
/// persistent `Vec<LeaderboardEntry>` rewritten on every resolution, so an
/// unbounded limit lets its storage entry grow with the player set. It can
/// never usefully exceed the player cap.
pub const MAX_LEADERBOARD_LIMIT: u32 = 100;

/// Validate a requested leaderboard size before persisting it.
pub fn validate_leaderboard_limit(limit: u32) -> Result<u32, ArenaError> {
    if limit == 0 || limit > MAX_LEADERBOARD_LIMIT {
        return Err(ArenaError::InvalidLeaderboardLimit);
    }
    Ok(limit)
}

// ── Oracle freshness policy (#1512) ─────────────────────────────────────────
//
// Defines how old an oracle observation may be before yield-dependent
// mutations (currently `resolve_round`) must refuse to use it. Per-instance,
// admin-configurable via `set_oracle_freshness_policy` (mirrors
// `update_platform_fee`'s pattern — no `initialize` signature change), with
// a validated hard-coded default applied until the admin reconfigures it.

/// Schema version of `OracleFreshnessPolicy`. Bumped only on a breaking shape
/// change, so an indexer/backend reading `set_oracle_freshness_policy`
/// events can tell which fields to expect.
pub const FRESHNESS_POLICY_VERSION: u32 = 1;

/// Applied at first read until an admin calls `set_oracle_freshness_policy`.
pub const DEFAULT_ORACLE_MAX_AGE_SECS: u64 = 3_600;
pub const DEFAULT_ORACLE_WARN_AGE_SECS: u64 = 1_800;
/// Hard ceiling no policy may exceed, regardless of admin configuration —
/// keeps a misconfigured policy from silently disabling freshness
/// enforcement altogether (e.g. a multi-year max age).
pub const MAX_ORACLE_MAX_AGE_SECS: u64 = 86_400;

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OracleFreshnessPolicy {
    /// An observation older than this many seconds is `Stale` and
    /// `resolve_round` refuses to use it.
    pub max_age_secs: u64,
    /// An observation older than this many seconds (but not yet
    /// `max_age_secs`) is `Warning` — still usable, but surfaced via event
    /// for alerting before it actually blocks anything.
    pub warn_age_secs: u64,
    pub version: u32,
}

impl OracleFreshnessPolicy {
    pub fn default_policy() -> Self {
        OracleFreshnessPolicy {
            max_age_secs: DEFAULT_ORACLE_MAX_AGE_SECS,
            warn_age_secs: DEFAULT_ORACLE_WARN_AGE_SECS,
            version: FRESHNESS_POLICY_VERSION,
        }
    }
}

/// Validate a freshness policy before persisting it (startup/reconfiguration
/// validation, per #1512's acceptance criteria).
pub fn validate_freshness_policy(policy: &OracleFreshnessPolicy) -> Result<(), ArenaError> {
    if policy.max_age_secs == 0 || policy.warn_age_secs == 0 {
        return Err(ArenaError::InvalidFreshnessPolicy);
    }
    if policy.warn_age_secs > policy.max_age_secs {
        return Err(ArenaError::InvalidFreshnessPolicy);
    }
    if policy.max_age_secs > MAX_ORACLE_MAX_AGE_SECS {
        return Err(ArenaError::InvalidFreshnessPolicy);
    }
    Ok(())
}

/// Lifecycle state of an arena.
///
/// Transitions: Open → Active → Finished
///              Open → Cancelled  (admin cancel before game starts)
#[contracttype]
#[derive(Clone, PartialEq, Eq, Debug)]
pub enum GameState {
    Open,
    Active,
    Finished,
    /// Admin cancelled before the game started; all entry fees refunded.
    Cancelled,
    /// Prize has been distributed to the winner; arena is fully resolved.
    Settled,
}

/// A player's coin-flip choice for a round.
#[contracttype]
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Choice {
    Heads,
    Tails,
    /// Third choice used by arenas created with `option_count == 3`.
    Option3,
}

impl Choice {
    /// Returns the canonical byte representation used in the commitment hash.
    pub fn to_byte(self) -> u8 {
        match self {
            Choice::Heads => 0,
            Choice::Tails => 1,
            Choice::Option3 => 2,
        }
    }
}

/// Top-level arena configuration stored in persistent storage.
#[contracttype]
#[derive(Clone)]
pub struct ArenaConfig {
    /// The **host** of this arena: the address that runs the game and
    /// moderates the lobby.
    ///
    /// The field is still called `admin` on chain. Renaming it would change
    /// the stored map's keys and break every deployed arena, so the role split
    /// of #1629 keeps the name and redefines what it authorises: the host
    /// drives the game (`start_round`, lobby moderation, `resolve_round`) and
    /// hands the role on through `propose_admin` / `accept_admin`, while the
    /// protocol powers — upgrade, platform fee, pause, force-cancel — belong
    /// to the protocol admin the factory names. See `contract/ARCHITECTURE.md`
    /// for the full role matrix.
    pub admin: Address,
    pub stake_token: Address,
    /// Address of the yield-bearing RWA vault adapter contract.
    pub yield_vault: Address,
    pub entry_fee: i128,
    pub state: GameState,
    /// Emergency circuit breaker. When true, state-mutating gameplay entry
    /// points reject until the protocol admin unpauses the arena, or until
    /// the pause outlives `MAX_PAUSE_DURATION_SECONDS` (#1629).
    pub paused: bool,
    /// Total number of players that have ever joined this arena. Kept in sync
    /// by `ArenaStorage::add_player` so it can be read without scanning storage.
    pub player_count: u32,
    /// Number of active players remaining in the game (not eliminated). Kept in sync
    /// by `ArenaStorage::add_player` and `resolve_round` so it can be read without scanning storage.
    pub active_player_count: u32,
    /// Cumulative yield accrued across all resolved rounds.
    pub cumulative_yield: i128,
    /// Ledger timestamp (seconds) after which commitments are no longer
    /// accepted and the reveal phase begins.
    pub commit_deadline: u64,
    /// Number of completed rounds so far. Incremented when a round resolves.
    pub round_count: u32,
    /// On-chain oracle contract that supplies the current USDY yield rate in
    /// basis points. Called once per `resolve_round` to snapshot the rate.
    /// If the oracle is unavailable the round defaults to 0 bps yield.
    pub oracle_contract: Address,
    pub factory: Address,
    pub pool_id: u32,
    /// Platform fee in basis points, snapshotted from the global admin-configured
    /// value at `initialize` time (see `ArenaContract::update_platform_fee`).
    /// Max 1000 bps (10%). Not currently deducted anywhere in the payout path —
    /// `claim` pays out principal + yield in full; wiring an actual fee cut into
    /// that flow is a deliberate follow-up, not implied by this field's presence.
    pub platform_fee_bps: u32,
}

/// Wrapper for a pending admin transfer proposal.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PendingAdmin {
    pub new_admin: Address,
}

/// A two-step upgrade proposal with a timelock.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PendingUpgrade {
    pub wasm_hash: BytesN<32>,
    pub proposed_at: u64,
}

/// Per-player state stored in persistent storage, keyed by the player address.
///
/// Returned (alongside the address) by `get_players` so indexers, analytics
/// tools, and the backend event processor can sync arena state without
/// replaying the `player_joined` event log.
#[contracttype]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TransitionInitiator {
    Host,
    Keeper,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq, Default)]
pub struct PlayerState {
    /// Whether the player is still in the game (not yet eliminated).
    pub active: bool,
    /// Number of rounds the player has survived so far.
    pub rounds_survived: u32,
}

/// Per-round resolution metadata stored in persistent storage.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RoundResult {
    pub round: u32,
    pub eliminated: u32,
    pub survivors: u32,
    pub yield_snapshot: YieldSnapshot,
}

/// Per-round yield snapshot stored in persistent storage, keyed by round number.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct YieldSnapshot {
    pub round: u32,
    pub rate_bps: u32,
    pub accrued: i128,
}

/// A single entry in the on-chain leaderboard.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LeaderboardEntry {
    pub player: Address,
    pub rounds_survived: u32,
}

/// Why a player is out of the game (#1582). `resolve_round` persists one of
/// `Majority`, `NoReveal` or `NoCommit` at elimination time, because the
/// round's commitments and choices are cleared when it resolves.
///
/// `NotEliminated` and `Unrecorded` exist so `PlayerStatus` can carry the
/// reason without an `Option` of a custom type, which `#[contracttype]` does
/// not support as a struct field.
#[contracttype]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EliminationReason {
    /// The player is still in the game, or never joined.
    NotEliminated,
    /// Revealed the side chosen by the majority.
    Majority,
    /// Committed but did not reveal before the round resolved.
    NoReveal,
    /// Did not commit during the round.
    NoCommit,
    /// Eliminated before reasons were recorded.
    Unrecorded,
}

/// Where the arena currently is in its lifecycle (#1582).
///
/// Derived from `GameState`, the round counter, and the ledger clock; never
/// stored. `Open` is split into `Lobby` and `Intermission`, and `Active` into
/// `Commit` and `Reveal`, because each pair gates different player actions.
#[contracttype]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ArenaPhase {
    /// Recruiting players; no round has been played yet.
    Lobby,
    /// A round is running and commitments are accepted.
    Commit,
    /// The commit deadline has passed; reveals are accepted until resolution.
    Reveal,
    /// Between rounds: more than one survivor remains and the next round has not started.
    Intermission,
    /// One survivor remains and the prize is unclaimed.
    Finished,
    /// The prize has been claimed.
    Settled,
    /// The arena was cancelled; joined players may claim refunds.
    Cancelled,
}

/// What an arena owes and to whom, for the payout contract's on-chain
/// validation (#1632). Returned by `ArenaContract::get_settlement`.
///
/// The payout contract decodes this with its own mirror of the struct, so the
/// field names and types are an ABI shared with `payout::ArenaSettlement`.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Settlement {
    /// `true` once the final round left exactly one survivor (`Finished`),
    /// and still `true` after that winner claimed (`Settled`).
    pub finished: bool,
    /// The recorded winner; `None` until the arena finishes, and forever for
    /// an arena that was cancelled.
    pub winner: Option<Address>,
    /// Upper bound on what the winner is owed: every entry fee plus the yield
    /// recorded across resolved rounds.
    pub prize: i128,
    /// Token the prize is denominated in.
    pub stake_token: Address,
    /// Factory pool id, so the payout contract can confirm with the factory
    /// that this arena is genuine.
    pub pool_id: u32,
}

/// The full pool configuration of an arena, returned by `get_pool_config`
/// (#1572). Field names and types mirror the factory's `PoolConfig` so an
/// off-chain rematch prefill decodes one shape from either contract.
///
/// `round_duration` is `0` until the first round has started — the duration
/// is recorded at `start_round`, not `initialize`.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PoolConfigView {
    pub stake_token: Address,
    pub yield_vault: Address,
    pub entry_fee: i128,
    pub oracle_contract: Address,
    pub min_players: u32,
    pub max_players: u32,
    pub round_duration: u64,
    pub start_deadline: u64,
    /// The factory contract that deployed this arena, so rematch tooling can
    /// run its token/vault/oracle/host-limit checks without a reverse lookup.
    pub factory: Address,
    /// The factory pool id this arena was created under.
    pub pool_id: u32,
}

/// Every per-player fact a client needs to gate arena actions, returned by
/// `get_player_status` in a single read (#1582).
///
/// `committed` and `revealed` describe `current_round` and are only `true`
/// while a round is running (`Commit`/`Reveal`).
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PlayerStatus {
    /// The address is on the roster.
    pub joined: bool,
    /// Joined and not eliminated.
    pub active: bool,
    /// Submitted a commitment for `current_round`.
    pub committed: bool,
    /// Revealed a choice for `current_round`.
    pub revealed: bool,
    /// Round in which the player was eliminated, if any.
    pub eliminated_round: Option<u32>,
    /// Why the player was eliminated; `NotEliminated` otherwise.
    pub elimination_reason: EliminationReason,
    pub refund_claimed: bool,
    /// The player is the recorded winner.
    pub winner: bool,
    /// The round in progress, or the last completed round when none is running.
    pub current_round: u32,
    pub phase: ArenaPhase,
    /// Payer who funded this player's sponsored entry (#1715). `None` for a
    /// self-funded join. Refunds on cancellation are paid to this address,
    /// while prizes are always paid to the player.
    pub sponsor: Option<Address>,
}

/// Error codes returned by arena contract functions.
///
/// Must use `#[contracterror]` (not `#[contracttype]`) so the Soroban macro
/// can derive the `From<soroban_sdk::Error>` / `Into<soroban_sdk::Error>` impls
/// required by `#[contractimpl]` when the function returns `Result<_, ArenaError>`.
#[contracterror]
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ArenaError {
    /// Returned when a caller attempts to perform an operation they are not authorized to perform.
    ///
    /// Note that most standard authorization checks are handled automatically by Soroban's
    /// `require_auth` mechanism, which panics rather than returning a Rust error.
    Unauthorized = 1,

    /// Returned when a player attempts to reveal their choice before the commitment phase has ended
    /// (i.e. before the `commit_deadline` has passed), or when the admin attempts to resolve a round
    /// when the arena is not in the `Active` state.
    RoundNotActive = 4,

    /// Returned during round resolution when no round start timestamp is recorded in storage.
    RoundNotStarted = 5,

    /// Returned when trying to resolve a round before the grace period (round duration) has not yet passed.
    GracePeriodNotElapsed = 6,

    /// Returned when a player's revealed choice and salt do not match the cryptographic commitment
    /// they previously submitted.
    InvalidReveal = 7,

    /// Returned when a player attempts to reveal their choice, but they have not submitted a
    /// commitment for the current round.
    MissingCommitment = 8,

    /// Returned when a player attempts to reveal their choice, but they have already successfully
    /// revealed their choice for the current round.
    ChoiceAlreadyRevealed = 9,

    /// Returned when a caller attempts to call `initialize` on an arena contract that has
    /// already been initialized.
    AlreadyInitialized = 10,

    /// Returned when a player attempts to claim the prize, but the arena is not in the `Finished` state.
    GameNotFinished = 11,

    /// Returned when a player attempts to claim a prize they have already claimed, or when a payout
    /// has already been executed for this game.
    PrizeAlreadyClaimed = 12,

    /// Returned when an eliminated player attempts to claim the prize or perform an action reserved for
    /// surviving players.
    PlayerEliminated = 13,

    /// Returned when a caller attempts to accept the admin role, but there is no pending admin
    /// transfer proposal recorded.
    NoPendingAdmin = 14,

    /// Returned when the vault address provided during initialization is invalid (e.g. not a contract
    /// or not responding to the required interface).
    InvalidVaultAddress = 15,

    /// Returned when a state-mutating gameplay entry point is called while the contract is paused
    /// by the admin (emergency circuit breaker).
    ContractPaused = 16,

    /// Returned when the arena is in an invalid lifecycle state for the requested operation.
    ///
    /// Examples include attempting to join or cancel an arena that is already in progress/finished,
    /// or starting a round when the game is not in a valid state.
    InvalidGameState = 17,

    /// Returned when an operation is performed on an arena that has not yet been initialized.
    NotInitialized = 18,

    /// Returned when `start_round` is called with fewer than `MIN_PLAYERS_TO_START` active players.
    /// Prevents degenerate single-player or zero-player games where one player can win trivially.
    NotEnoughPlayers = 19,

    /// Returned when a banned player attempts to join a new arena.
    PlayerBanned = 20,

    /// Returned when the arena creator/admin attempts to join their own arena.
    CreatorCannotJoin = 21,

    /// Returned when a player attempts to join after the arena has reached capacity.
    ArenaFull = 22,

    /// Returned when configured player limits are invalid.
    InvalidPlayerLimits = 23,

    /// Returned when a guarded state-changing entry point is called again before
    /// its previous invocation has cleared the temporary reentrancy guard.
    ReentrantCall = 24,

    /// Returned when a player attempts to claim a refund, but they have already claimed it.
    RefundAlreadyClaimed = 25,

    /// Returned when a player attempts to claim a refund, but the arena is not in the Cancelled state.
    ArenaNotCancelled = 26,

    /// Returned when a player attempts to claim a refund or perform an action, but they are not registered.
    NotAPlayer = 27,

    /// Returned when an operation is attempted before the required deadline has passed.
    DeadlineTooSoon = 28,

    /// Returned when a player who has already joined the arena tries to join again.
    AlreadyJoined = 29,

    /// Returned when `execute_upgrade` is called before the timelock has elapsed after
    /// `propose_upgrade`.
    UpgradeTimelockPending = 30,

    /// Returned when `execute_upgrade` is called without a prior `propose_upgrade`.
    NoPendingUpgrade = 31,

    /// Returned when `initialize` is called with entry_fee <= 0.
    InvalidEntryFee = 32,

    /// Returned when `submit_commitment` is called after the commit deadline has passed.
    CommitPhaseEnded = 33,
    /// Returned when `initialize` or `start_round` is called with invalid duration.
    InvalidDuration = 34,

    /// Returned when vault deposit fails during `join_arena` or other token staking operations.
    /// The entry fee token transfer succeeded but the vault deposit did not. The contract
    /// rolls back the token transfer so no funds are left permanently locked.
    VaultDepositFailed = 35,

    /// Returned when `update_platform_fee` is called with a value above `MAX_PLATFORM_FEE_BPS`.
    InvalidPlatformFee = 36,

    /// Returned by `join_arena` once at least one round has been played.
    ///
    /// The arena returns to `Open` between rounds so `start_round` can run
    /// again, so `state == Open` alone does not mean the lobby is still
    /// recruiting. Joining after eliminations would let a latecomer buy in at
    /// the original entry fee against a thinned field.
    ArenaAlreadyStarted = 37,

    /// Returned by `configure_leaderboard_limit` when `limit` is 0 or above
    /// `MAX_LEADERBOARD_LIMIT` (#1455). Appended; existing ordinals unchanged.
    InvalidLeaderboardLimit = 38,

    /// Returned by `set_oracle_freshness_policy` when `warn_age_secs`
    /// exceeds `max_age_secs`, either is 0, or `max_age_secs` exceeds
    /// `MAX_ORACLE_MAX_AGE_SECS` (#1512). Appended; existing ordinals unchanged.
    InvalidFreshnessPolicy = 39,

    /// Returned by `resolve_round` when the oracle's latest observation is
    /// older than the arena's configured `max_age_secs`, or was never
    /// recorded at all (#1512). Recoverable: the admin can retry once the
    /// oracle has published a fresh observation, or raise the policy's
    /// `max_age_secs` via `set_oracle_freshness_policy` if the
    /// existing threshold is inappropriate for this arena.
    StaleOracleData = 40,

    /// Returned by `join_arena` when the arena's configured start deadline has
    /// passed and the first round has not started (#1579). The lobby is
    /// closed, so entry is refused and the arena can be cancelled by anyone
    /// via `cancel_unstarted`.
    StartDeadlinePassed = 41,

    /// Returned by `cancel_unstarted` when this arena has no start deadline
    /// configured (#1579). Arenas deployed by a factory always have one; the
    /// explicit error keeps an unconfigured arena from being cancelled under
    /// the permissionless path.
    NoStartDeadline = 42,

    /// Returned by `leave_arena` or `ban_player` when the vault cannot release
    /// the player's entry fee (#1580, #1581). The whole call reverts, so the
    /// player is neither removed nor refunded partially.
    VaultWithdrawFailed = 43,

    /// Returned by fund-moving entry points while the protocol admin has set
    /// the factory-wide emergency pause (#1583). Distinct from
    /// `ContractPaused`, which is this arena's own host-controlled pause.
    GloballyPaused = 44,

    /// Returned by `configure_player_limits` once at least one player has
    /// joined (#1640). Players joined under advertised limits, so those
    /// limits are frozen for them: a host must not lower the minimum to
    /// start with a smaller field than promised, nor the maximum below the
    /// count already present.
    ArenaAlreadyHasPlayers = 45,

    /// Returned by `resolve_round_page` when `start` is ahead of the
    /// persisted cursor (#1639). Tallying or applying out of order would
    /// silently skip players, so the gap is refused; replaying a page at or
    /// behind the cursor is a no-op instead.
    ResolutionCursorMismatch = 46,

    /// Returned by `finalize_resolution` before every resolution page has
    /// been applied (#1639), or when no paged resolution has been started.
    ResolutionIncomplete = 47,

    /// Returned when a state-changing entrypoint detects a storage layout
    /// older than `CURRENT_STORAGE_VERSION` and requires explicit migration.
    MigrationPending = 48,

    /// Returned by `claim_refund` while the arena's principal is still held by
    /// the yield vault because a cancellation-time withdrawal failed (#1631).
    /// The arena cannot pay refunds from its own balance until `retry_withdraw`
    /// succeeds. Appended; existing ordinals unchanged.
    FundsInVault = 49,

    /// Returned by a protocol-only entry point when the arena cannot resolve a
    /// protocol admin (#1629). The arena reads its protocol admin from the
    /// factory that deployed it, so this means the factory is not a contract,
    /// or predates the `admin` view that #1629 added.
    NoProtocolAdmin = 50,

    /// Returned by `top_up_settlement` when the amount is not positive
    /// (#1901), or when the arena is already `Settled`/`Cancelled` or the
    /// prize has been claimed — a top-up after settlement can never reach the
    /// settlement pool, so accepting it would silently strand the reserve's
    /// funds inside a finished arena.
    InvalidSettlementTopUp = 51,

    /// Returned when joining a 1v1 challenge that was sent to someone else
    /// (#1925).
    NotInvited = 52,

    /// Returned by `join_arena`, `join_arena_for` and `start_round` while the
    /// factory registry lists the arena's vault, oracle or stake token as
    /// `Disabled` (#1973). The arena can then be wound down with `wind_down`.
    DependencyDisabled = 53,

    /// Returned by `wind_down` when none of the arena's vault, oracle or
    /// stake token is `Disabled` (#1973), so there is nothing to wind down.
    WindDownNotRequired = 54,
}

/// Stage of the paged `resolve_round` pipeline (#1639).
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ResolutionPhase {
    /// Pages are reading choices to build the round-wide tally.
    Tally,
    /// The tally is final; pages are applying eliminations to the working
    /// list and clearing each slice's round data.
    Apply,
    /// Everything is applied; if this round ends the game, pages are
    /// reading the roster to build the leaderboard.
    Leaderboard,
    /// All pages are done; `finalize_resolution` may run.
    Ready,
}

/// Progress of a paged resolution (#1639), returned by `resolve_round_page`.
///
/// `processed` is the idempotent cursor: the next call must pass it as
/// `start`. `total` is the length of the current phase's list (the working
/// list for `Tally`/`Apply`, the full roster for `Leaderboard`). A phase
/// transition resets `processed` to 0 and switches `total`.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ResolutionProgress {
    pub round: u32,
    pub phase: ResolutionPhase,
    pub processed: u32,
    pub total: u32,
    pub heads: u32,
    pub tails: u32,
    pub eliminated: u32,
    pub survivors: u32,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ArenaStatus {
    Pending,
    Active,
    Finished,
    Cancelled,
}

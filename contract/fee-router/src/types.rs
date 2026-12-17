use soroban_sdk::{BytesN, contracterror, contracttype};

/// Maximum allowed `staking_share_bps` value (100 %, i.e. all fees to stakers).
pub const MAX_STAKING_SHARE_BPS: u32 = 10_000;

/// Minimum flush amount in token base units.
///
/// Guards against dust-flush griefing: a caller who repeatedly flushes 1-unit
/// amounts burns their own XLM fee budget but also forces the staking contract
/// to process a reward epoch for a trivially small amount, which can
/// accumulate rounding loss for stakers.  Any flush below this floor is
/// deferred until the balance grows.
pub const MIN_FLUSH_AMOUNT: i128 = 1_000_000; // 0.1 token at 7 decimals

/// Timelock period (seconds) that must elapse between `propose_staking_share`
/// and `commit_staking_share`.  One week gives stakers time to react before a
/// governance change takes effect.
pub const STAKING_SHARE_TIMELOCK_SECS: u64 = 7 * 24 * 60 * 60;

/// Timelock for the reserve destination's fee share (#1901).  The reserve is
/// a protocol-safety mechanism: routing more fees into it changes how quickly
/// shortfalls can be covered, so the change is timelocked like the staking
/// share rather than applied instantly by an admin key.
pub const RESERVE_SHARE_TIMELOCK_SECS: u64 = 7 * 24 * 60 * 60;

/// Timelock for the on-chain jackpot destination's fee share (#1903).  Awards
/// are computed against the funded balance, so a share change must be visible
/// to players before it takes effect.
pub const JACKPOT_SHARE_TIMELOCK_SECS: u64 = 7 * 24 * 60 * 60;

/// Split destinations whose fee share is governed by a timelocked bps value.
/// Reserve covers arena settlement shortfalls (#1901); the jackpot contract
/// funds pending jackpot awards (#1903).
#[contracttype]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum SplitDestination {
    Reserve,
    Jackpot,
}

/// Timelock period (seconds) between `propose_upgrade` and `upgrade`. Matches
/// the arena's upgrade timelock.
pub const UPGRADE_TIMELOCK_SECS: u64 = 24 * 60 * 60;

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PendingShareChange {
    /// The proposed new value of `staking_share_bps`.
    pub new_bps: u32,
    /// Ledger timestamp after which the change may be committed.
    pub execute_after: u64,
}

/// Timelocked fee-share change for a split destination (#1901, #1903).
/// One pending change per destination, stored under its own storage key so a
/// reserve proposal never overwrites a jackpot proposal.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PendingDestinationShare {
    /// Destination whose share is being changed.
    pub destination: SplitDestination,
    /// The proposed new share, in basis points.
    pub new_bps: u32,
    /// Ledger timestamp after which the change may be committed.
    pub execute_after: u64,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PendingUpgrade {
    /// Hash of the uploaded WASM to install.
    pub wasm_hash: BytesN<32>,
    /// Ledger timestamp from which the upgrade may be applied.
    pub execute_after: u64,
}

#[contracterror]
#[derive(Copy, Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
#[repr(u32)]
pub enum FeeRouterError {
    NotInitialized = 1,
    AlreadyInitialized = 2,
    Unauthorized = 3,
    /// `staking_share_bps` exceeds `MAX_STAKING_SHARE_BPS`.
    InvalidShareBps = 4,
    /// Flush amount is below `MIN_FLUSH_AMOUNT`; the balance is preserved.
    BelowMinFlushAmount = 5,
    /// No longer returned: since #1884 a flush against an empty staking pool
    /// succeeds and emits `FEE_DEFR`. The code stays reserved.
    StakingPoolEmpty = 6,
    /// A checked arithmetic operation would overflow or underflow i128.
    ArithmeticOverflow = 7,
    /// No pending share change has been proposed.
    NoPendingShareChange = 8,
    /// The timelock on the pending share change has not yet elapsed.
    TimelockNotExpired = 9,
    /// `new_admin` has not been proposed yet.
    NoPendingAdmin = 10,
    /// A committed split would route more than 100% of a flush to
    /// staking + reserve + jackpot (#1901, #1903). Conservation guard.
    InvalidSplitBps = 11,
    /// A destination's share is non-zero but its contract address has not
    /// been configured. The flush defers (balance preserved) rather than
    /// silently re-routing that slice to the treasury.
    DestinationNotSet = 12,
    /// No timelocked destination-share change has been proposed.
    NoPendingDestinationShare = 13,
    /// The router is paused; no fees are taken in or flushed.
    Paused = 14,
    /// Storage is in an older layout; call `migrate` first.
    MigrationPending = 15,
    /// No upgrade has been proposed.
    NoPendingUpgrade = 16,
    /// The timelock on the pending upgrade has not yet elapsed.
    UpgradeTimelockPending = 17,
    /// The hash passed to `upgrade` is not the proposed one.
    UpgradeHashMismatch = 18,
}

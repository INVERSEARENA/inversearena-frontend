use soroban_sdk::{contracterror, contracttype};

/// Length of a cover-accounting day in ledger seconds. Cover usage resets on
/// UTC day boundaries derived from the ledger timestamp (#1901).
pub const DAY_SECONDS: u64 = 86_400;

/// Timelock delay for admin withdrawals (3 days in ledger seconds).
pub const WITHDRAWAL_TIMELOCK_SECONDS: u64 = 259_200;

/// Maximum per-arena cap an admin may configure, in token base units. A cap
/// above this is almost certainly a mis-entered decimal amount; refusing it
/// keeps a typo from disabling the per-arena guard entirely.
pub const MAX_CAP_ATOMIC: i128 = i128::MAX / 1_000;

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Caps {
    /// Maximum cumulative cover per arena over the reserve's lifetime.
    pub per_arena_atomic: i128,
    /// Maximum total cover per UTC day across all arenas.
    pub per_day_atomic: i128,
}

#[contracterror]
#[derive(Copy, Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
#[repr(u32)]
pub enum ReserveError {
    NotInitialized = 1,
    AlreadyInitialized = 2,
    Unauthorized = 3,
    /// A cover or deposit amount was zero or negative.
    InvalidAmount = 4,
    /// A configured cap was negative or above `MAX_CAP_ATOMIC`.
    InvalidCap = 5,
    /// The arena's cumulative cover would exceed its per-arena cap.
    PerArenaCapExceeded = 6,
    /// The cumulative cover for the current UTC day would exceed the per-day cap.
    DailyCapExceeded = 7,
    /// The reserve holds less than the requested cover.
    InsufficientBalance = 8,
    /// A checked arithmetic operation would overflow i128.
    ArithmeticOverflow = 9,
    /// No pending admin transfer has been proposed.
    NoPendingAdmin = 10,
    /// The arena is not registered with the factory.
    UnregisteredArena = 11,
    /// The arena has no shortfall.
    NoShortfall = 12,
    /// A pending withdrawal has already been proposed for the given admin.
    WithdrawalAlreadyPending = 13,
    /// No pending withdrawal to execute.
    NoPendingWithdrawal = 14,
    /// The timelock period has not elapsed for the pending withdrawal.
    WithdrawalTimelocked = 15,
}

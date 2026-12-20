use crate::types::{Caps, ReserveError};
use soroban_sdk::{Address, Env, IntoVal, TryFromVal, Val, contracttype};

pub(crate) const PERSISTENT_TTL_THRESHOLD: u32 = 518_400;
pub(crate) const PERSISTENT_TTL_EXTEND_TO: u32 = 6_307_200;

#[contracttype]
#[derive(Clone, Debug)]
pub struct PendingWithdrawal {
    pub recipient: Address,
    pub amount: i128,
    pub proposed_at: u64,
}

#[contracttype]
pub enum DataKey {
    /// Protocol admin (governance).
    Admin,
    /// Pending admin during a two-step transfer.
    PendingAdmin,
    /// The single stake token this reserve can distribute.
    Token,
    /// Configured cover caps (#1901).
    Caps,
    /// Tracked reserve balance; mirrored against the token balance for audits.
    Balance,
    /// Allow-listed keeper addresses that may call `cover` (#1901).
    Keeper(Address),
    /// Cumulative cover delivered to one arena.
    ArenaCovered(Address),
    /// Cumulative cover delivered during one UTC day (timestamp / DAY_SECONDS).
    DayCovered(u64),
    /// Factory contract address for arena registry verification.
    Factory,
    /// Pending withdrawal proposal: (recipient, amount, proposed_at_timestamp).
    PendingWithdrawal,
}

pub struct ReserveStorage;

impl ReserveStorage {
    fn extend<K: IntoVal<Env, Val>>(env: &Env, key: &K) {
        if env.storage().persistent().has(key) {
            env.storage().persistent().extend_ttl(
                key,
                PERSISTENT_TTL_THRESHOLD,
                PERSISTENT_TTL_EXTEND_TO,
            );
        }
    }

    fn set<K: IntoVal<Env, Val>, V: IntoVal<Env, Val>>(env: &Env, key: &K, value: &V) {
        env.storage().persistent().set(key, value);
        Self::extend(env, key);
    }

    fn get<K: IntoVal<Env, Val>, V: TryFromVal<Env, Val>>(env: &Env, key: &K) -> Option<V> {
        Self::extend(env, key);
        env.storage().persistent().get(key)
    }

    // ── admin ─────────────────────────────────────────────────────────────────

    pub fn has_admin(env: &Env) -> bool {
        Self::extend(env, &DataKey::Admin);
        env.storage().persistent().has(&DataKey::Admin)
    }

    pub fn save_admin(env: &Env, admin: &Address) {
        Self::set(env, &DataKey::Admin, admin);
    }

    pub fn load_admin(env: &Env) -> Result<Address, ReserveError> {
        Self::get(env, &DataKey::Admin).ok_or(ReserveError::NotInitialized)
    }

    pub fn save_pending_admin(env: &Env, addr: &Address) {
        Self::set(env, &DataKey::PendingAdmin, addr);
    }

    pub fn load_pending_admin(env: &Env) -> Option<Address> {
        Self::get(env, &DataKey::PendingAdmin)
    }

    pub fn delete_pending_admin(env: &Env) {
        env.storage().persistent().remove(&DataKey::PendingAdmin);
    }

    // ── token / caps / balance ────────────────────────────────────────────────

    pub fn save_token(env: &Env, token: &Address) {
        Self::set(env, &DataKey::Token, token);
    }

    pub fn load_token(env: &Env) -> Result<Address, ReserveError> {
        Self::get(env, &DataKey::Token).ok_or(ReserveError::NotInitialized)
    }

    pub fn save_caps(env: &Env, caps: &Caps) {
        Self::set(env, &DataKey::Caps, caps);
    }

    pub fn load_caps(env: &Env) -> Result<Caps, ReserveError> {
        Self::get(env, &DataKey::Caps).ok_or(ReserveError::NotInitialized)
    }

    pub fn load_balance(env: &Env) -> i128 {
        Self::get(env, &DataKey::Balance).unwrap_or(0i128)
    }

    pub fn save_balance(env: &Env, amount: i128) {
        Self::set(env, &DataKey::Balance, &amount);
    }

    // ── keeper allow-list ─────────────────────────────────────────────────────

    pub fn save_keeper(env: &Env, keeper: &Address, allowed: bool) {
        Self::set(env, &DataKey::Keeper(keeper.clone()), &allowed);
    }

    pub fn is_keeper(env: &Env, keeper: &Address) -> bool {
        Self::get(env, &DataKey::Keeper(keeper.clone())).unwrap_or(false)
    }

    // ── cover accounting ──────────────────────────────────────────────────────

    pub fn load_arena_covered(env: &Env, arena: &Address) -> i128 {
        Self::get(env, &DataKey::ArenaCovered(arena.clone())).unwrap_or(0i128)
    }

    pub fn save_arena_covered(env: &Env, arena: &Address, amount: i128) {
        Self::set(env, &DataKey::ArenaCovered(arena.clone()), &amount);
    }

    pub fn load_day_covered(env: &Env, day: u64) -> i128 {
        Self::get(env, &DataKey::DayCovered(day)).unwrap_or(0i128)
    }

    pub fn save_day_covered(env: &Env, day: u64, amount: i128) {
        Self::set(env, &DataKey::DayCovered(day), &amount);
    }

    // ── factory registry ──────────────────────────────────────────────────────

    pub fn save_factory(env: &Env, factory: &Address) {
        Self::set(env, &DataKey::Factory, factory);
    }

    pub fn load_factory(env: &Env) -> Result<Address, ReserveError> {
        Self::get(env, &DataKey::Factory).ok_or(ReserveError::NotInitialized)
    }

    // ── withdrawal proposal ───────────────────────────────────────────────────

    pub fn save_pending_withdrawal(env: &Env, withdrawal: &PendingWithdrawal) {
        Self::set(env, &DataKey::PendingWithdrawal, withdrawal);
    }

    pub fn load_pending_withdrawal(env: &Env) -> Option<PendingWithdrawal> {
        Self::get(env, &DataKey::PendingWithdrawal)
    }

    pub fn delete_pending_withdrawal(env: &Env) {
        env.storage().persistent().remove(&DataKey::PendingWithdrawal);
    }
}

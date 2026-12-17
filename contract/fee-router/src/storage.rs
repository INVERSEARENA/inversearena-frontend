use crate::types::{FeeRouterError, PendingDestinationShare, PendingShareChange, PendingUpgrade};
use soroban_sdk::{Address, Env, IntoVal, Val, contracttype};

// ─── TTL constants (matching arena/staking pattern) ──────────────────────────
pub(crate) const PERSISTENT_TTL_THRESHOLD: u32 = 518_400;
pub(crate) const PERSISTENT_TTL_EXTEND_TO: u32 = 6_307_200;

// ─── Storage keys ─────────────────────────────────────────────────────────────
#[contracttype]
#[derive(Clone)]
pub enum DataKey {
    /// Protocol admin address.
    Admin,
    /// Pending admin during a two-step transfer.
    PendingAdmin,
    /// Address of the staking contract.
    StakingContract,
    /// Address of the protocol treasury.
    Treasury,
    /// `staking_share_bps`: basis-points of each flush that go to staking.
    StakingShareBps,
    /// Pending timelocked change to `StakingShareBps`.
    PendingShareChange,
    /// Accumulated token balance per token (waiting to be flushed).
    Balance(Address),
    /// Address of the protocol shortfall-reserve contract (#1901).
    ReserveContract,
    /// `reserve_share_bps`: basis-points of each flush routed to the reserve.
    ReserveShareBps,
    /// Pending timelocked change to `ReserveShareBps` (#1901).
    PendingReserveShare,
    /// Address of the on-chain jackpot funding contract/account (#1903).
    JackpotContract,
    /// `jackpot_share_bps`: basis-points of each flush routed to the jackpot.
    JackpotShareBps,
    /// Pending timelocked change to `JackpotShareBps` (#1903).
    PendingJackpotShare,
    /// Version of the storage layout the data is in.
    StorageVersion,
    /// Emergency pause flag.
    Paused,
    /// Pending timelocked upgrade.
    PendingUpgrade,
}

/// Storage layout this code reads and writes. Version 1 is the original
/// layout; the keys added since are optional, so it has not changed.
pub const CURRENT_STORAGE_VERSION: u32 = 1;

pub struct RouterStorage;

impl RouterStorage {
    // ── helpers ───────────────────────────────────────────────────────────────

    fn extend<K: IntoVal<Env, Val>>(env: &Env, key: &K) {
        if env.storage().persistent().has(key) {
            env.storage().persistent().extend_ttl(
                key,
                PERSISTENT_TTL_THRESHOLD,
                PERSISTENT_TTL_EXTEND_TO,
            );
        }
    }

    // ── storage version ───────────────────────────────────────────────────────

    /// Routers deployed before the version was recorded are in layout 1.
    pub fn load_storage_version(env: &Env) -> u32 {
        Self::extend(env, &DataKey::StorageVersion);
        env.storage()
            .persistent()
            .get(&DataKey::StorageVersion)
            .unwrap_or(1)
    }

    pub fn save_storage_version(env: &Env, version: u32) {
        env.storage()
            .persistent()
            .set(&DataKey::StorageVersion, &version);
        Self::extend(env, &DataKey::StorageVersion);
    }

    pub fn require_current_storage_version(env: &Env) -> Result<(), FeeRouterError> {
        if Self::load_storage_version(env) < CURRENT_STORAGE_VERSION {
            return Err(FeeRouterError::MigrationPending);
        }
        Ok(())
    }

    /// No layout change needs data rewritten yet, so this only records the
    /// version. `_max_steps` is part of the shared `migrate` interface.
    pub fn migrate(env: &Env, _max_steps: u32) -> u32 {
        Self::save_storage_version(env, CURRENT_STORAGE_VERSION);
        CURRENT_STORAGE_VERSION
    }

    // ── pause ─────────────────────────────────────────────────────────────────

    pub fn save_paused(env: &Env, paused: bool) {
        env.storage().persistent().set(&DataKey::Paused, &paused);
        Self::extend(env, &DataKey::Paused);
    }

    pub fn is_paused(env: &Env) -> bool {
        Self::extend(env, &DataKey::Paused);
        env.storage()
            .persistent()
            .get(&DataKey::Paused)
            .unwrap_or(false)
    }

    // ── pending upgrade ───────────────────────────────────────────────────────

    pub fn save_pending_upgrade(env: &Env, pending: &PendingUpgrade) {
        env.storage()
            .persistent()
            .set(&DataKey::PendingUpgrade, pending);
        Self::extend(env, &DataKey::PendingUpgrade);
    }

    pub fn load_pending_upgrade(env: &Env) -> Option<PendingUpgrade> {
        Self::extend(env, &DataKey::PendingUpgrade);
        env.storage().persistent().get(&DataKey::PendingUpgrade)
    }

    pub fn delete_pending_upgrade(env: &Env) {
        env.storage().persistent().remove(&DataKey::PendingUpgrade);
    }

    // ── admin ─────────────────────────────────────────────────────────────────

    pub fn has_admin(env: &Env) -> bool {
        Self::extend(env, &DataKey::Admin);
        env.storage().persistent().has(&DataKey::Admin)
    }

    pub fn save_admin(env: &Env, admin: &Address) {
        env.storage().persistent().set(&DataKey::Admin, admin);
        Self::extend(env, &DataKey::Admin);
    }

    pub fn load_admin(env: &Env) -> Result<Address, FeeRouterError> {
        Self::extend(env, &DataKey::Admin);
        env.storage()
            .persistent()
            .get(&DataKey::Admin)
            .ok_or(FeeRouterError::NotInitialized)
    }

    pub fn save_pending_admin(env: &Env, addr: &Address) {
        env.storage().persistent().set(&DataKey::PendingAdmin, addr);
        Self::extend(env, &DataKey::PendingAdmin);
    }

    pub fn load_pending_admin(env: &Env) -> Option<Address> {
        Self::extend(env, &DataKey::PendingAdmin);
        env.storage().persistent().get(&DataKey::PendingAdmin)
    }

    pub fn delete_pending_admin(env: &Env) {
        env.storage().persistent().remove(&DataKey::PendingAdmin);
    }

    // ── staking / treasury ────────────────────────────────────────────────────

    pub fn save_staking_contract(env: &Env, addr: &Address) {
        env.storage()
            .persistent()
            .set(&DataKey::StakingContract, addr);
        Self::extend(env, &DataKey::StakingContract);
    }

    pub fn load_staking_contract(env: &Env) -> Result<Address, FeeRouterError> {
        Self::extend(env, &DataKey::StakingContract);
        env.storage()
            .persistent()
            .get(&DataKey::StakingContract)
            .ok_or(FeeRouterError::NotInitialized)
    }

    pub fn save_treasury(env: &Env, addr: &Address) {
        env.storage().persistent().set(&DataKey::Treasury, addr);
        Self::extend(env, &DataKey::Treasury);
    }

    pub fn load_treasury(env: &Env) -> Result<Address, FeeRouterError> {
        Self::extend(env, &DataKey::Treasury);
        env.storage()
            .persistent()
            .get(&DataKey::Treasury)
            .ok_or(FeeRouterError::NotInitialized)
    }

    // ── staking share bps ─────────────────────────────────────────────────────

    pub fn save_staking_share_bps(env: &Env, bps: u32) {
        env.storage()
            .persistent()
            .set(&DataKey::StakingShareBps, &bps);
        Self::extend(env, &DataKey::StakingShareBps);
    }

    pub fn load_staking_share_bps(env: &Env) -> u32 {
        Self::extend(env, &DataKey::StakingShareBps);
        env.storage()
            .persistent()
            .get(&DataKey::StakingShareBps)
            .unwrap_or(0u32)
    }

    // ── pending share change ──────────────────────────────────────────────────

    pub fn save_pending_share_change(env: &Env, change: &PendingShareChange) {
        env.storage()
            .persistent()
            .set(&DataKey::PendingShareChange, change);
        Self::extend(env, &DataKey::PendingShareChange);
    }

    pub fn load_pending_share_change(env: &Env) -> Option<PendingShareChange> {
        Self::extend(env, &DataKey::PendingShareChange);
        env.storage()
            .persistent()
            .get(&DataKey::PendingShareChange)
    }

    pub fn delete_pending_share_change(env: &Env) {
        env.storage()
            .persistent()
            .remove(&DataKey::PendingShareChange);
    }

    // ── per-token accumulated balance ─────────────────────────────────────────

    pub fn load_balance(env: &Env, token: &Address) -> i128 {
        let key = DataKey::Balance(token.clone());
        Self::extend(env, &key);
        env.storage().persistent().get(&key).unwrap_or(0i128)
    }

    pub fn save_balance(env: &Env, token: &Address, amount: i128) {
        let key = DataKey::Balance(token.clone());
        env.storage().persistent().set(&key, &amount);
        Self::extend(env, &key);
    }

    // ── split destinations: reserve (#1901) and jackpot (#1903) ─────────────

    /// Destination plumbing shared by both contracts: address, share bps and
    /// the pending timelocked share change. Absent optional values decode to
    /// "not configured / zero share", so a pre-upgrade storage layout keeps
    /// reading as zero slices instead of failing.
    pub fn save_destination(env: &Env, key: DataKey, addr: &Address) {
        env.storage().persistent().set(&key, addr);
        Self::extend(env, &key);
    }

    pub fn load_destination(env: &Env, key: DataKey) -> Option<Address> {
        Self::extend(env, &key);
        env.storage().persistent().get(&key)
    }

    pub fn save_destination_share(env: &Env, key: DataKey, bps: u32) {
        env.storage().persistent().set(&key, &bps);
        Self::extend(env, &key);
    }

    pub fn load_destination_share(env: &Env, key: DataKey) -> u32 {
        Self::extend(env, &key);
        env.storage().persistent().get(&key).unwrap_or(0u32)
    }

    pub fn save_pending_destination_share(env: &Env, key: DataKey, change: &PendingDestinationShare) {
        env.storage().persistent().set(&key, change);
        Self::extend(env, &key);
    }

    pub fn load_pending_destination_share(env: &Env, key: &DataKey) -> Option<PendingDestinationShare> {
        Self::extend(env, key);
        env.storage().persistent().get(key)
    }

    pub fn delete_pending_destination_share(env: &Env, key: &DataKey) {
        env.storage().persistent().remove(key);
    }
}

#![allow(dead_code)]
use crate::types::{
    ArenaMetadata, ArenaStatus, FactoryError, PoolIntegration, RegistryEntry, RegistryKind,
    MAX_ARENAS_PAGE_SIZE,
};
use soroban_sdk::{Address, BytesN, Env, IntoVal, Val, Vec, contracttype};

pub(crate) const PERSISTENT_TTL_THRESHOLD: u32 = 518_400;
pub(crate) const PERSISTENT_TTL_EXTEND_TO: u32 = 6_307_200;

#[contracttype]
pub enum DataKey {
    CreatorStake(Address),
    Admin,
    PendingAdmin,
    MinStake,
    ArenaWasmHash,
    PoolSequence,
    Whitelisted(Address),
    ApprovedVault(Address),
    ApprovedOracle(Address),
    ActivePoolCount(Address),
    MaxActivePools,
    PoolCount,
    Pool(u32),
    Paused,
    SupportedToken(Address),
    SupportedTokens,
    /// Instance-storage flag for the protocol-wide emergency pause (#1583).
    GlobalPaused,
    /// #1613: Number of pools indexed for a host (all pages combined).
    HostPoolCount(Address),
    /// #1613: One page of the host's pool-ID index.
    HostPoolPage(Address, u32),
    /// #1613: Bucket of pool IDs currently in an arena status.
    StatusBucket(ArenaStatus),
    /// #1634: Stake token an approved vault was registered with. Kept apart
    /// from the `ApprovedVault` flag so existing flag entries still decode.
    ApprovedVaultToken(Address),
    /// #1688: Lifecycle state of a registry entry. Kept apart from the
    /// approval flags so entries that predate the lifecycle (an unknown
    /// legacy entry) still decode as `Active`.
    VaultLifecycle(Address),
    /// #1688: Lifecycle state of an approved oracle.
    OracleLifecycle(Address),
    /// #1688: Lifecycle state of a supported stake token.
    TokenLifecycle(Address),
    /// #1688: Registry revision, bumped on every lifecycle change. Off-chain
    /// caches use it to tell a stale snapshot from a current one.
    RegistryRevision,
    /// #1688: The integrations a pool was created with.
    PoolIntegration(u32),
    /// #1688: Number of pools that still carry a liability against an
    /// integration — created, but not yet finished or cancelled.
    LiveUse(RegistryKind, Address),
    StorageVersion,
    /// #1924: Account allowed to push refunds on every arena, besides the admin.
    RefundKeeper,
    /// #1925: Neutral account that hosts every 1v1 challenge arena.
    ChallengeHost,
    /// #1971: Bond token, tier table and unbonding delay.
    BondConfig,
    /// #1971: A creator's bond.
    CreatorBond(Address),
    /// #1971: Sum of every bond held, active and unbonding.
    BondedTotal,
}

#[contracttype]
#[derive(Clone)]
pub struct CreatorStakeRecord {
    pub creator: Address,
    pub amount: i128,
    /// Token the stake was collected in, so it can be refunded on reclaim.
    pub stake_token: Address,
}

pub const CURRENT_STORAGE_VERSION: u32 = 1;
pub struct FactoryStorage;

impl FactoryStorage {
    pub fn load_storage_version(env: &Env) -> u32 {
        Self::extend_persistent_ttl(env, &DataKey::StorageVersion);
        env.storage().persistent().get(&DataKey::StorageVersion).unwrap_or(CURRENT_STORAGE_VERSION)
    }
    pub fn save_storage_version(env: &Env, v: u32) {
        Self::extend_persistent_ttl(env, &DataKey::StorageVersion);
        env.storage().persistent().set(&DataKey::StorageVersion, &v);
        Self::extend_persistent_ttl(env, &DataKey::StorageVersion);
    }
    pub fn require_current_storage_version(env: &Env) -> Result<(), FactoryError> {
        if Self::load_storage_version(env) < CURRENT_STORAGE_VERSION { return Err(FactoryError::MigrationPending); }
        Ok(())
    }
    pub fn migrate(env: &Env, _max_steps: u32) -> u32 {
        let v = Self::load_storage_version(env);
        if v < CURRENT_STORAGE_VERSION { Self::save_storage_version(env, CURRENT_STORAGE_VERSION); }
        CURRENT_STORAGE_VERSION
    }

    fn extend_persistent_ttl<K>(env: &Env, key: &K)
    where
        K: IntoVal<Env, Val>,
    {
        if env.storage().persistent().has(key) {
            env.storage().persistent().extend_ttl(
                key,
                PERSISTENT_TTL_THRESHOLD,
                PERSISTENT_TTL_EXTEND_TO,
            );
        }
    }

    pub fn has_admin(env: &Env) -> bool {
        Self::extend_persistent_ttl(env, &DataKey::Admin);
        env.storage().persistent().has(&DataKey::Admin)
    }

    pub fn save_admin(env: &Env, admin: &Address) {
        Self::extend_persistent_ttl(env, &DataKey::Admin);
        env.storage().persistent().set(&DataKey::Admin, admin);
        Self::extend_persistent_ttl(env, &DataKey::Admin);
    }

    pub fn load_admin(env: &Env) -> Result<Address, FactoryError> {
        Self::extend_persistent_ttl(env, &DataKey::Admin);
        env.storage()
            .persistent()
            .get(&DataKey::Admin)
            .ok_or(FactoryError::NotInitialized)
    }

    pub fn save_refund_keeper(env: &Env, keeper: Option<Address>) {
        match keeper {
            Some(keeper) => env
                .storage()
                .instance()
                .set(&DataKey::RefundKeeper, &keeper),
            None => env.storage().instance().remove(&DataKey::RefundKeeper),
        }
    }

    pub fn load_refund_keeper(env: &Env) -> Option<Address> {
        env.storage().instance().get(&DataKey::RefundKeeper)
    }

    pub fn save_challenge_host(env: &Env, host: Option<Address>) {
        match host {
            Some(host) => env.storage().instance().set(&DataKey::ChallengeHost, &host),
            None => env.storage().instance().remove(&DataKey::ChallengeHost),
        }
    }

    pub fn load_challenge_host(env: &Env) -> Option<Address> {
        env.storage().instance().get(&DataKey::ChallengeHost)
    }

    pub fn save_pending_admin(env: &Env, admin: &Address) {
        Self::extend_persistent_ttl(env, &DataKey::PendingAdmin);
        env.storage()
            .persistent()
            .set(&DataKey::PendingAdmin, admin);
        Self::extend_persistent_ttl(env, &DataKey::PendingAdmin);
    }

    pub fn load_pending_admin(env: &Env) -> Option<Address> {
        Self::extend_persistent_ttl(env, &DataKey::PendingAdmin);
        env.storage().persistent().get(&DataKey::PendingAdmin)
    }

    pub fn delete_pending_admin(env: &Env) {
        env.storage()
            .persistent()
            .remove(&DataKey::PendingAdmin);
    }

    pub fn save_min_stake(env: &Env, min_stake: i128) {
        Self::extend_persistent_ttl(env, &DataKey::MinStake);
        env.storage()
            .persistent()
            .set(&DataKey::MinStake, &min_stake);
        Self::extend_persistent_ttl(env, &DataKey::MinStake);
    }

    pub fn load_min_stake(env: &Env) -> Result<i128, FactoryError> {
        Self::extend_persistent_ttl(env, &DataKey::MinStake);
        env.storage()
            .persistent()
            .get(&DataKey::MinStake)
            .ok_or(FactoryError::NotInitialized)
    }

    pub fn set_whitelisted(env: &Env, host: &Address, whitelisted: bool) {
        Self::extend_persistent_ttl(env, &DataKey::Whitelisted(host.clone()));
        env.storage()
            .persistent()
            .set(&DataKey::Whitelisted(host.clone()), &whitelisted);
        Self::extend_persistent_ttl(env, &DataKey::Whitelisted(host.clone()));
    }

    pub fn is_whitelisted(env: &Env, host: &Address) -> bool {
        Self::extend_persistent_ttl(env, &DataKey::Whitelisted(host.clone()));
        env.storage()
            .persistent()
            .get(&DataKey::Whitelisted(host.clone()))
            .unwrap_or(false)
    }

    pub fn save_arena_wasm_hash(env: &Env, wasm_hash: &BytesN<32>) {
        Self::extend_persistent_ttl(env, &DataKey::ArenaWasmHash);
        env.storage()
            .persistent()
            .set(&DataKey::ArenaWasmHash, wasm_hash);
        Self::extend_persistent_ttl(env, &DataKey::ArenaWasmHash);
    }

    pub fn load_arena_wasm_hash(env: &Env) -> Result<BytesN<32>, FactoryError> {
        Self::extend_persistent_ttl(env, &DataKey::ArenaWasmHash);
        env.storage()
            .persistent()
            .get(&DataKey::ArenaWasmHash)
            .ok_or(FactoryError::WasmHashNotSet)
    }

    pub fn next_pool_id(env: &Env) -> Result<u32, FactoryError> {
        Self::extend_persistent_ttl(env, &DataKey::PoolSequence);
        let current = env
            .storage()
            .persistent()
            .get(&DataKey::PoolSequence)
            .unwrap_or(0u32);
        let next = current
            .checked_add(1)
            .ok_or(FactoryError::PoolLimitReached)?;
        Self::extend_persistent_ttl(env, &DataKey::PoolSequence);
        env.storage()
            .persistent()
            .set(&DataKey::PoolSequence, &next);
        Self::extend_persistent_ttl(env, &DataKey::PoolSequence);
        Ok(next)
    }

    pub fn set_approved_vault(env: &Env, vault: &Address, approved: bool) {
        Self::extend_persistent_ttl(env, &DataKey::ApprovedVault(vault.clone()));
        env.storage()
            .persistent()
            .set(&DataKey::ApprovedVault(vault.clone()), &approved);
        Self::extend_persistent_ttl(env, &DataKey::ApprovedVault(vault.clone()));
    }

    pub fn is_approved_vault(env: &Env, vault: &Address) -> bool {
        Self::extend_persistent_ttl(env, &DataKey::ApprovedVault(vault.clone()));
        env.storage()
            .persistent()
            .get(&DataKey::ApprovedVault(vault.clone()))
            .unwrap_or(false)
    }

    /// Record the stake token `vault` was approved with (#1634).
    pub fn save_approved_vault_token(env: &Env, vault: &Address, token: &Address) {
        let key = DataKey::ApprovedVaultToken(vault.clone());
        env.storage().persistent().set(&key, token);
        Self::extend_persistent_ttl(env, &key);
    }

    /// The stake token `vault` was approved with, or `None` if it was never
    /// approved, was removed, or was approved before #1634.
    pub fn load_approved_vault_token(env: &Env, vault: &Address) -> Option<Address> {
        let key = DataKey::ApprovedVaultToken(vault.clone());
        Self::extend_persistent_ttl(env, &key);
        env.storage().persistent().get(&key)
    }

    pub fn remove_approved_vault_token(env: &Env, vault: &Address) {
        env.storage()
            .persistent()
            .remove(&DataKey::ApprovedVaultToken(vault.clone()));
    }

    pub fn set_approved_oracle(env: &Env, oracle: &Address, approved: bool) {
        Self::extend_persistent_ttl(env, &DataKey::ApprovedOracle(oracle.clone()));
        env.storage()
            .persistent()
            .set(&DataKey::ApprovedOracle(oracle.clone()), &approved);
        Self::extend_persistent_ttl(env, &DataKey::ApprovedOracle(oracle.clone()));
    }

    pub fn is_approved_oracle(env: &Env, oracle: &Address) -> bool {
        Self::extend_persistent_ttl(env, &DataKey::ApprovedOracle(oracle.clone()));
        env.storage()
            .persistent()
            .get(&DataKey::ApprovedOracle(oracle.clone()))
            .unwrap_or(false)
    }

    pub fn save_creator_stake(env: &Env, arena: &Address, record: &CreatorStakeRecord) {
        Self::extend_persistent_ttl(env, &DataKey::CreatorStake(arena.clone()));
        env.storage()
            .persistent()
            .set(&DataKey::CreatorStake(arena.clone()), record);
        Self::extend_persistent_ttl(env, &DataKey::CreatorStake(arena.clone()));
    }

    pub fn load_creator_stake(env: &Env, arena: &Address) -> Option<CreatorStakeRecord> {
        Self::extend_persistent_ttl(env, &DataKey::CreatorStake(arena.clone()));
        env.storage()
            .persistent()
            .get(&DataKey::CreatorStake(arena.clone()))
    }

    pub fn remove_creator_stake(env: &Env, arena: &Address) {
        env.storage()
            .persistent()
            .remove(&DataKey::CreatorStake(arena.clone()));
    }

    // ── Active Pool Count ─────────────────────────────────────────────────

    pub fn load_active_pool_count(env: &Env, creator: &Address) -> u32 {
        Self::extend_persistent_ttl(env, &DataKey::ActivePoolCount(creator.clone()));
        env.storage()
            .persistent()
            .get(&DataKey::ActivePoolCount(creator.clone()))
            .unwrap_or(0)
    }

    pub fn save_active_pool_count(env: &Env, creator: &Address, count: u32) {
        Self::extend_persistent_ttl(env, &DataKey::ActivePoolCount(creator.clone()));
        env.storage()
            .persistent()
            .set(&DataKey::ActivePoolCount(creator.clone()), &count);
        Self::extend_persistent_ttl(env, &DataKey::ActivePoolCount(creator.clone()));
    }

    pub fn increment_active_pool_count(env: &Env, creator: &Address) -> u32 {
        let current = Self::load_active_pool_count(env, creator);
        let new = current.checked_add(1).unwrap_or(u32::MAX);
        Self::save_active_pool_count(env, creator, new);
        new
    }

    pub fn decrement_active_pool_count(env: &Env, creator: &Address) -> u32 {
        let current = Self::load_active_pool_count(env, creator);
        if current > 0 {
            let new = current - 1;
            Self::save_active_pool_count(env, creator, new);
            new
        } else {
            0
        }
    }

    // ── Pause / Unpause ───────────────────────────────────────────────────

    pub fn is_paused(env: &Env) -> bool {
        Self::extend_persistent_ttl(env, &DataKey::Paused);
        env.storage()
            .persistent()
            .get(&DataKey::Paused)
            .unwrap_or(false)
    }

    pub fn set_paused(env: &Env, paused: bool) {
        Self::extend_persistent_ttl(env, &DataKey::Paused);
        env.storage().persistent().set(&DataKey::Paused, &paused);
        Self::extend_persistent_ttl(env, &DataKey::Paused);
    }

    /// Protocol-wide emergency pause read by every arena (#1583).
    ///
    /// Kept in instance storage: invoking the factory already loads its
    /// instance entry, so an arena's cross-contract check adds no further
    /// ledger entry.
    pub fn is_globally_paused(env: &Env) -> bool {
        env.storage().instance().extend_ttl(
            PERSISTENT_TTL_THRESHOLD,
            PERSISTENT_TTL_EXTEND_TO,
        );
        env.storage()
            .instance()
            .get(&DataKey::GlobalPaused)
            .unwrap_or(false)
    }

    pub fn set_globally_paused(env: &Env, paused: bool) {
        env.storage().instance().set(&DataKey::GlobalPaused, &paused);
        env.storage().instance().extend_ttl(
            PERSISTENT_TTL_THRESHOLD,
            PERSISTENT_TTL_EXTEND_TO,
        );
    }

    // ── Pool Metadata ─────────────────────────────────────────────────────

    pub fn pool_count(env: &Env) -> u32 {
        Self::extend_persistent_ttl(env, &DataKey::PoolCount);
        env.storage()
            .persistent()
            .get(&DataKey::PoolCount)
            .unwrap_or(0)
    }

    pub fn save_pool(env: &Env, pool_id: u32, metadata: &ArenaMetadata) {
        Self::extend_persistent_ttl(env, &DataKey::Pool(pool_id));
        env.storage()
            .persistent()
            .set(&DataKey::Pool(pool_id), metadata);
        Self::extend_persistent_ttl(env, &DataKey::Pool(pool_id));
    }

    pub fn load_pool(env: &Env, pool_id: u32) -> Option<ArenaMetadata> {
        Self::extend_persistent_ttl(env, &DataKey::Pool(pool_id));
        env.storage().persistent().get(&DataKey::Pool(pool_id))
    }

    pub fn update_pool_status(env: &Env, pool_id: u32, status: &ArenaStatus) {
        if let Some(mut meta) = Self::load_pool(env, pool_id) {
            meta.status = status.clone();
            Self::save_pool(env, pool_id, &meta);
        }
    }

    pub fn increment_pool_count(env: &Env) -> u32 {
        let count = Self::pool_count(env) + 1;
        Self::extend_persistent_ttl(env, &DataKey::PoolCount);
        env.storage().persistent().set(&DataKey::PoolCount, &count);
        Self::extend_persistent_ttl(env, &DataKey::PoolCount);
        count
    }

    // ── Max Active Pools Config ───────────────────────────────────────────

    pub fn has_max_active_pools(env: &Env) -> bool {
        Self::extend_persistent_ttl(env, &DataKey::MaxActivePools);
        env.storage().persistent().has(&DataKey::MaxActivePools)
    }

    pub fn load_max_active_pools(env: &Env) -> u32 {
        Self::extend_persistent_ttl(env, &DataKey::MaxActivePools);
        env.storage()
            .persistent()
            .get(&DataKey::MaxActivePools)
            .unwrap_or(10)
    }

    pub fn save_max_active_pools(env: &Env, max: u32) {
        Self::extend_persistent_ttl(env, &DataKey::MaxActivePools);
        env.storage()
            .persistent()
            .set(&DataKey::MaxActivePools, &max);
        Self::extend_persistent_ttl(env, &DataKey::MaxActivePools);
    }

    // ── Supported Token Registry ──────────────────────────────────────────

    pub fn set_supported_token(env: &Env, token: &Address, supported: bool) {
        Self::extend_persistent_ttl(env, &DataKey::SupportedToken(token.clone()));
        env.storage()
            .persistent()
            .set(&DataKey::SupportedToken(token.clone()), &supported);
        Self::extend_persistent_ttl(env, &DataKey::SupportedToken(token.clone()));

        Self::extend_persistent_ttl(env, &DataKey::SupportedTokens);
        let current: Vec<Address> = env
            .storage()
            .persistent()
            .get(&DataKey::SupportedTokens)
            .unwrap_or(Vec::new(env));
        let mut next = Vec::new(env);
        for index in 0..current.len() {
            if let Some(existing) = current.get(index) {
                if existing != *token {
                    next.push_back(existing);
                }
            }
        }
        if supported {
            next.push_back(token.clone());
        }
        Self::extend_persistent_ttl(env, &DataKey::SupportedTokens);
        env.storage().persistent().set(&DataKey::SupportedTokens, &next);
        Self::extend_persistent_ttl(env, &DataKey::SupportedTokens);
    }

    pub fn list_supported_tokens(env: &Env, offset: u32, limit: u32) -> Vec<Address> {
        Self::extend_persistent_ttl(env, &DataKey::SupportedTokens);
        let current: Vec<Address> = env
            .storage()
            .persistent()
            .get(&DataKey::SupportedTokens)
            .unwrap_or(Vec::new(env));
        let end = offset.saturating_add(limit.min(50)).min(current.len());
        let mut result = Vec::new(env);
        for index in offset..end {
            if let Some(token) = current.get(index) {
                result.push_back(token);
            }
        }
        result
    }

    pub fn is_supported_token(env: &Env, token: &Address) -> bool {
        Self::extend_persistent_ttl(env, &DataKey::SupportedToken(token.clone()));
        env.storage()
            .persistent()
            .get(&DataKey::SupportedToken(token.clone()))
            .unwrap_or(false)
    }

    // ── Secondary indexes (#1613) ───────────────────────────────────────────

    /// Number of pool IDs stored per page of the host index. Matches
    /// `MAX_ARENAS_PAGE_SIZE` so host paging and arena paging stay aligned.
    pub const HOST_POOLS_PAGE_SIZE: u32 = MAX_ARENAS_PAGE_SIZE;

    /// Append `pool_id` to the host's pool index, spilling into a new page
    /// once the current one holds `HOST_POOLS_PAGE_SIZE` entries.
    pub fn index_host_pool(env: &Env, host: &Address, pool_id: u32) {
        let count_key = DataKey::HostPoolCount(host.clone());
        Self::extend_persistent_ttl(env, &count_key);
        let count: u32 = env.storage().persistent().get(&count_key).unwrap_or(0);

        let page_key = DataKey::HostPoolPage(host.clone(), count / Self::HOST_POOLS_PAGE_SIZE);
        Self::extend_persistent_ttl(env, &page_key);
        let mut page: Vec<u32> = env.storage().persistent().get(&page_key).unwrap_or(Vec::new(env));
        page.push_back(pool_id);

        env.storage().persistent().set(&page_key, &page);
        Self::extend_persistent_ttl(env, &page_key);
        env.storage().persistent().set(&count_key, &(count + 1));
        Self::extend_persistent_ttl(env, &count_key);
    }

    /// Total pools indexed for `host` across all pages.
    pub fn host_pool_count(env: &Env, host: &Address) -> u32 {
        let count_key = DataKey::HostPoolCount(host.clone());
        Self::extend_persistent_ttl(env, &count_key);
        env.storage().persistent().get(&count_key).unwrap_or(0)
    }

    /// Return page `page` (0-indexed) of the host's pool-ID index. An empty
    /// page means the caller has iterated past the end.
    pub fn get_host_pools_page(env: &Env, host: &Address, page: u32) -> Vec<u32> {
        let page_key = DataKey::HostPoolPage(host.clone(), page);
        Self::extend_persistent_ttl(env, &page_key);
        env.storage().persistent().get(&page_key).unwrap_or(Vec::new(env))
    }

    fn load_status_bucket(env: &Env, status: &ArenaStatus) -> Vec<u32> {
        let key = DataKey::StatusBucket(status.clone());
        Self::extend_persistent_ttl(env, &key);
        env.storage().persistent().get(&key).unwrap_or(Vec::new(env))
    }

    fn save_status_bucket(env: &Env, status: &ArenaStatus, ids: &Vec<u32>) {
        let key = DataKey::StatusBucket(status.clone());
        Self::extend_persistent_ttl(env, &key);
        env.storage().persistent().set(&key, ids);
        Self::extend_persistent_ttl(env, &key);
    }

    fn position_of(ids: &Vec<u32>, pool_id: u32) -> Option<u32> {
        for i in 0..ids.len() {
            if ids.get(i) == Some(pool_id) {
                return Some(i);
            }
        }
        None
    }

    /// Add `pool_id` to `status`'s bucket. Idempotent: re-indexing an ID that
    /// is already present is a no-op.
    pub fn index_pool_status(env: &Env, pool_id: u32, status: &ArenaStatus) {
        let mut ids = Self::load_status_bucket(env, status);
        if Self::position_of(&ids, pool_id).is_none() {
            ids.push_back(pool_id);
            Self::save_status_bucket(env, status, &ids);
        }
    }

    /// Move `pool_id` from the `from` bucket to the `to` bucket using an
    /// O(1) swap-remove — bucket order is not stable across transitions.
    pub fn transition_pool_status(env: &Env, pool_id: u32, from: &ArenaStatus, to: &ArenaStatus) {
        let mut old = Self::load_status_bucket(env, from);
        if let Some(pos) = Self::position_of(&old, pool_id) {
            let last_index = old.len() - 1;
            if pos == last_index {
                old.pop_back();
            } else if let Some(tail) = old.pop_back() {
                old.set(pos, tail);
            }
            Self::save_status_bucket(env, from, &old);
        }

        let mut new = Self::load_status_bucket(env, to);
        if Self::position_of(&new, pool_id).is_none() {
            new.push_back(pool_id);
            Self::save_status_bucket(env, to, &new);
        }
    }

    /// Slice the `status` bucket at `offset` / `limit` (clamped to
    /// `MAX_ARENAS_PAGE_SIZE`). Ordering is NOT stable across transitions.
    pub fn get_pools_by_status(env: &Env, status: &ArenaStatus, offset: u32, limit: u32) -> Vec<u32> {
        let ids = Self::load_status_bucket(env, status);
        let start = offset.min(ids.len());
        let end = start.saturating_add(limit.min(MAX_ARENAS_PAGE_SIZE)).min(ids.len());
        let mut out: Vec<u32> = Vec::new(env);
        for i in start..end {
            if let Some(id) = ids.get(i) {
                out.push_back(id);
            }
        }
        out
    }

    /// Wire ordinal for `status`, used by the versioned `pool_st` event payload.
    pub fn arena_status_ordinal(status: &ArenaStatus) -> u32 {
        match status {
            ArenaStatus::Pending => 0,
            ArenaStatus::Active => 1,
            ArenaStatus::Finished => 2,
            ArenaStatus::Cancelled => 3,
        }
    }

    // ── #1688: registry lifecycle ────────────────────────────────────────

    /// Record the lifecycle state of a registry entry.
    pub fn save_lifecycle(env: &Env, kind: &RegistryKind, address: &Address, entry: &RegistryEntry) {
        let key = Self::lifecycle_key(kind, address);
        env.storage().persistent().set(&key, entry);
        Self::extend_persistent_ttl(env, &key);
    }

    /// The lifecycle record of a registry entry, or `None` for an entry that
    /// predates the lifecycle (#1688).
    pub fn load_lifecycle(env: &Env, kind: &RegistryKind, address: &Address) -> Option<RegistryEntry> {
        let key = Self::lifecycle_key(kind, address);
        Self::extend_persistent_ttl(env, &key);
        env.storage().persistent().get(&key)
    }

    fn lifecycle_key(kind: &RegistryKind, address: &Address) -> DataKey {
        match kind {
            RegistryKind::Token => DataKey::TokenLifecycle(address.clone()),
            RegistryKind::Vault => DataKey::VaultLifecycle(address.clone()),
            RegistryKind::Oracle => DataKey::OracleLifecycle(address.clone()),
        }
    }

    /// The current registry revision (#1688). Bumped on every lifecycle
    /// change so caches can be invalidated without replaying events.
    pub fn registry_revision(env: &Env) -> u64 {
        Self::extend_persistent_ttl(env, &DataKey::RegistryRevision);
        env.storage().persistent().get(&DataKey::RegistryRevision).unwrap_or(0)
    }

    /// Bump the registry revision and return the new value (#1688).
    pub fn bump_registry_revision(env: &Env) -> u64 {
        let next = Self::registry_revision(env).saturating_add(1);
        env.storage().persistent().set(&DataKey::RegistryRevision, &next);
        Self::extend_persistent_ttl(env, &DataKey::RegistryRevision);
        next
    }

    /// Record the integrations a pool was created with (#1688).
    pub fn save_pool_integration(env: &Env, pool_id: u32, integration: &PoolIntegration) {
        let key = DataKey::PoolIntegration(pool_id);
        env.storage().persistent().set(&key, integration);
        Self::extend_persistent_ttl(env, &key);
    }

    /// The integrations a pool was created with, or `None` for a pool that
    /// predates the registry tracking (#1688).
    pub fn load_pool_integration(env: &Env, pool_id: u32) -> Option<PoolIntegration> {
        let key = DataKey::PoolIntegration(pool_id);
        Self::extend_persistent_ttl(env, &key);
        env.storage().persistent().get(&key)
    }

    /// Record one more live pool against an integration (#1688).
    pub fn increment_live_use(env: &Env, kind: &RegistryKind, address: &Address) {
        let key = DataKey::LiveUse(kind.clone(), address.clone());
        Self::extend_persistent_ttl(env, &key);
        let next = env.storage().persistent().get::<_, u32>(&key).unwrap_or(0).saturating_add(1);
        env.storage().persistent().set(&key, &next);
        Self::extend_persistent_ttl(env, &key);
    }

    /// Drop one live pool from an integration (#1688).
    pub fn decrement_live_use(env: &Env, kind: &RegistryKind, address: &Address) {
        let key = DataKey::LiveUse(kind.clone(), address.clone());
        Self::extend_persistent_ttl(env, &key);
        let current = env.storage().persistent().get::<_, u32>(&key).unwrap_or(0);
        let next = if current <= 1 { 0 } else { current - 1 };
        env.storage().persistent().set(&key, &next);
        Self::extend_persistent_ttl(env, &key);
    }

    /// How many live pools still carry a liability against an integration
    /// (#1688). Counts pools created since the registry started tracking
    /// integrations.
    pub fn live_use(env: &Env, kind: &RegistryKind, address: &Address) -> u32 {
        let key = DataKey::LiveUse(kind.clone(), address.clone());
        Self::extend_persistent_ttl(env, &key);
        env.storage().persistent().get(&key).unwrap_or(0)
    }

    pub fn load_bonded_total(env: &Env) -> i128 {
        Self::extend_persistent_ttl(env, &DataKey::BondedTotal);
        env.storage().persistent().get(&DataKey::BondedTotal).unwrap_or(0)
    }

    pub fn adjust_bonded_total(env: &Env, delta: i128) -> Result<(), FactoryError> {
        let total = Self::load_bonded_total(env)
            .checked_add(delta)
            .ok_or(FactoryError::ArithmeticOverflow)?;
        env.storage().persistent().set(&DataKey::BondedTotal, &total);
        Self::extend_persistent_ttl(env, &DataKey::BondedTotal);
        Ok(())
    }
}

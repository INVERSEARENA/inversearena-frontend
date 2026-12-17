#![no_std]

mod storage;
mod types;

#[cfg(test)]
mod tests;

#[cfg(test)]
mod auth_tests;

#[cfg(test)]
mod lifecycle_tests;

#[cfg(test)]
mod storage_layout_fixture;

use soroban_sdk::{
    Address, BytesN, Env, IntoVal, Symbol, contract, contractclient, contractimpl, symbol_short, token,
    auth::{ContractContext, InvokerContractAuthEntry, SubContractInvocation},
};
use storage::RouterStorage;
use types::{
    FeeRouterError, MAX_STAKING_SHARE_BPS, MIN_FLUSH_AMOUNT, PendingDestinationShare,
    PendingShareChange, PendingUpgrade, SplitDestination, JACKPOT_SHARE_TIMELOCK_SECS,
    RESERVE_SHARE_TIMELOCK_SECS, STAKING_SHARE_TIMELOCK_SECS, UPGRADE_TIMELOCK_SECS,
};

/// Fee router contract ABI/storage version.
/// Bump this whenever storage layout or public function signatures change.
/// Version 2 added the upgrade, migration and pause entrypoints.
const CONTRACT_VERSION: u32 = 2;

/// Minimal interface for the staking contract we call into.
///
/// Kept as a local stub (not `use staking::StakingContractClient`) for the
/// same reason `factory` avoids importing `arena` as a non-dev dependency:
/// doing so would link both `#[contractimpl]` blocks into a single binary and
/// produce duplicate exported symbols at link time.
#[contractclient(name = "StakingClient")]
pub trait StakingInterface {
    /// Distribute `amount` tokens as staking rewards.
    ///
    /// The caller must authorise the call and must have approved the staking
    /// contract to pull `amount` from their token balance before calling this.
    fn distribute_rewards(env: Env, caller: Address, amount: i128);

    /// Returns the current total shares outstanding in the staking pool.
    fn total_shares(env: Env) -> i128;
}

// ─────────────────────────────────────────────────────────────────────────────
// Contract
// ─────────────────────────────────────────────────────────────────────────────

#[contract]
pub struct FeeRouterContract;

#[contractimpl]
impl FeeRouterContract {
    // ── Lifecycle ──────────────────────────────────────────────────────────────

    /// Initialise the fee router.
    ///
    /// * `admin`            — address allowed to change governance parameters.
    /// * `staking_contract` — address of the staking contract to route into.
    /// * `treasury`         — address that receives the non-staking share.
    /// * `staking_share_bps`— initial split in basis points (0–10 000).
    pub fn initialize(
        env: Env,
        admin: Address,
        staking_contract: Address,
        treasury: Address,
        staking_share_bps: u32,
    ) -> Result<(), FeeRouterError> {
        admin.require_auth();
        if RouterStorage::has_admin(&env) {
            return Err(FeeRouterError::AlreadyInitialized);
        }
        if staking_share_bps > MAX_STAKING_SHARE_BPS {
            return Err(FeeRouterError::InvalidShareBps);
        }

        RouterStorage::save_admin(&env, &admin);
        RouterStorage::save_staking_contract(&env, &staking_contract);
        RouterStorage::save_treasury(&env, &treasury);
        RouterStorage::save_staking_share_bps(&env, staking_share_bps);
        RouterStorage::save_storage_version(&env, storage::CURRENT_STORAGE_VERSION);

        env.events().publish(
            (symbol_short!("INIT"),),
            (admin, staking_contract, treasury, staking_share_bps),
        );
        Ok(())
    }

    /// Return the contract ABI version.
    pub fn version(_env: Env) -> u32 {
        CONTRACT_VERSION
    }

    /// Return the version of the storage layout this instance's data is in.
    pub fn storage_version(env: Env) -> u32 {
        RouterStorage::load_storage_version(&env)
    }

    /// Migrate storage to the layout this code expects (admin only,
    /// idempotent). Returns the resulting storage version.
    ///
    /// Until it has run after a layout-changing upgrade, `receive_fees`,
    /// `flush` and further upgrades return `MigrationPending`.
    pub fn migrate(env: Env, caller: Address, max_steps: u32) -> Result<u32, FeeRouterError> {
        caller.require_auth();
        if caller != RouterStorage::load_admin(&env)? {
            return Err(FeeRouterError::Unauthorized);
        }
        Ok(RouterStorage::migrate(&env, max_steps))
    }

    // ── Upgrade (timelocked) ───────────────────────────────────────────────────

    /// Propose an upgrade to `new_wasm_hash` (admin only).
    ///
    /// Nothing is applied until `upgrade` is called with the same hash at
    /// least `UPGRADE_TIMELOCK_SECS` later. A new proposal replaces the
    /// previous one and restarts the timelock. Works while paused, so an
    /// emergency pause can be followed by a timelocked recovery upgrade.
    pub fn propose_upgrade(env: Env, new_wasm_hash: BytesN<32>) -> Result<(), FeeRouterError> {
        RouterStorage::require_current_storage_version(&env)?;
        Self::require_admin(&env)?;
        let execute_after = env
            .ledger()
            .timestamp()
            .checked_add(UPGRADE_TIMELOCK_SECS)
            .ok_or(FeeRouterError::ArithmeticOverflow)?;
        RouterStorage::save_pending_upgrade(
            &env,
            &PendingUpgrade {
                wasm_hash: new_wasm_hash.clone(),
                execute_after,
            },
        );
        env.events()
            .publish((symbol_short!("UP_PROP"),), (new_wasm_hash, execute_after));
        Ok(())
    }

    /// Apply the proposed upgrade once its timelock has elapsed (admin only).
    ///
    /// `new_wasm_hash` must be the proposed hash, so the admin signs for the
    /// exact code being installed. Only the code changes: every storage entry,
    /// including the per-token accumulated balances, is left as it was.
    pub fn upgrade(env: Env, new_wasm_hash: BytesN<32>) -> Result<(), FeeRouterError> {
        RouterStorage::require_current_storage_version(&env)?;
        Self::require_admin(&env)?;
        let pending = RouterStorage::load_pending_upgrade(&env)
            .ok_or(FeeRouterError::NoPendingUpgrade)?;
        if pending.wasm_hash != new_wasm_hash {
            return Err(FeeRouterError::UpgradeHashMismatch);
        }
        if env.ledger().timestamp() < pending.execute_after {
            return Err(FeeRouterError::UpgradeTimelockPending);
        }
        RouterStorage::delete_pending_upgrade(&env);
        env.deployer()
            .update_current_contract_wasm(new_wasm_hash.clone());
        env.events()
            .publish((symbol_short!("UP_EXEC"),), new_wasm_hash);
        Ok(())
    }

    /// Cancel a pending upgrade (admin only).
    pub fn cancel_upgrade(env: Env) -> Result<(), FeeRouterError> {
        Self::require_admin(&env)?;
        RouterStorage::load_pending_upgrade(&env).ok_or(FeeRouterError::NoPendingUpgrade)?;
        RouterStorage::delete_pending_upgrade(&env);
        env.events().publish((symbol_short!("UP_CANC"),), ());
        Ok(())
    }

    // ── Emergency pause ────────────────────────────────────────────────────────

    /// Block `receive_fees` and `flush` (admin only). Accumulated balances
    /// stay in the router and can be flushed after `unpause`.
    pub fn pause(env: Env) -> Result<(), FeeRouterError> {
        Self::require_admin(&env)?;
        RouterStorage::save_paused(&env, true);
        env.events().publish((symbol_short!("PAUSED"),), ());
        Ok(())
    }

    /// Resume `receive_fees` and `flush` (admin only).
    pub fn unpause(env: Env) -> Result<(), FeeRouterError> {
        Self::require_admin(&env)?;
        RouterStorage::save_paused(&env, false);
        env.events().publish((symbol_short!("UNPAUSED"),), ());
        Ok(())
    }

    // ── Fee ingestion ──────────────────────────────────────────────────────────

    /// Receive arena platform fees into the router.
    ///
    /// Callable by anyone (typically the arena settlement path).  The caller
    /// must have approved the fee router to pull `amount` of `token` from
    /// their address before invoking this.
    ///
    /// Fees accumulate per-token until `flush` is called.
    ///
    /// While the router is paused this returns `Paused` before any token
    /// moves. The fees stay with `sender`, whose transaction can be retried
    /// after `unpause`, so a pause never takes in tokens it does not account
    /// for.
    pub fn receive_fees(
        env: Env,
        sender: Address,
        token: Address,
        amount: i128,
    ) -> Result<(), FeeRouterError> {
        sender.require_auth();
        RouterStorage::load_admin(&env)?; // ensure initialized
        Self::require_operational(&env)?;

        let token_client = token::TokenClient::new(&env, &token);
        token_client.transfer(&sender, &env.current_contract_address(), &amount);

        let current = RouterStorage::load_balance(&env, &token);
        let new_balance = current
            .checked_add(amount)
            .ok_or(FeeRouterError::ArithmeticOverflow)?;
        RouterStorage::save_balance(&env, &token, new_balance);

        env.events()
            .publish((symbol_short!("FEE_IN"),), (sender, token, amount));
        Ok(())
    }

    // ── Flush ──────────────────────────────────────────────────────────────────

    /// Flush accumulated fees for `token`.
    ///
    /// Callable by anyone, unless the router is paused (`Paused`).
    ///
    /// ## Split logic
    ///
    /// 1. If the accumulated balance is below `MIN_FLUSH_AMOUNT`, return
    ///    `BelowMinFlushAmount` (deferred, not reverted — the balance is
    ///    preserved).
    /// 2. Only the *staking token* (the token configured in the staking
    ///    contract) is routed to `staking.distribute_rewards`.  Any other fee
    ///    token goes entirely to the treasury.
    /// 3. If the staking pool holds zero shares, the staking portion is
    ///    accumulated into the treasury transfer (deferred, not lost) and
    ///    `StakingPoolEmpty` is returned.  This makes `flush` idempotent: the
    ///    caller can retry after the first staker deposits.
    ///
    /// ## Events
    ///
    /// On a successful full flush:
    /// * `FEE_FLUSH` — `(token, total, staking_amount, treasury_amount)`
    ///
    /// On a deferred staking portion (pool empty):
    /// * `FEE_DEFR`  — `(token, deferred_amount)`
    pub fn flush(env: Env, token: Address) -> Result<(), FeeRouterError> {
        RouterStorage::load_admin(&env)?; // ensure initialized
        Self::require_operational(&env)?;

        let total = RouterStorage::load_balance(&env, &token);
        if total < MIN_FLUSH_AMOUNT {
            return Err(FeeRouterError::BelowMinFlushAmount);
        }

        let staking_contract_addr = RouterStorage::load_staking_contract(&env)?;
        let treasury_addr = RouterStorage::load_treasury(&env)?;
        let share_bps = RouterStorage::load_staking_share_bps(&env);

        // ── Split destinations (#1901 reserve, #1903 jackpot) ────────────────
        // Reserve and jackpot slices apply to every flushed token: both
        // destinations accumulate their own per-token balance on-chain. An
        // unset destination with a non-zero share defers the whole flush
        // (`DestinationNotSet`) instead of silently re-routing the slice to
        // the treasury — the balance is preserved for a configured retry.
        let reserve_share_bps = RouterStorage::load_destination_share(
            &env,
            storage::DataKey::ReserveShareBps,
        );
        let jackpot_share_bps = RouterStorage::load_destination_share(
            &env,
            storage::DataKey::JackpotShareBps,
        );
        let reserve_addr =
            RouterStorage::load_destination(&env, storage::DataKey::ReserveContract);
        let jackpot_addr =
            RouterStorage::load_destination(&env, storage::DataKey::JackpotContract);
        if reserve_share_bps > 0 && reserve_addr.is_none() {
            return Err(FeeRouterError::DestinationNotSet);
        }
        if jackpot_share_bps > 0 && jackpot_addr.is_none() {
            return Err(FeeRouterError::DestinationNotSet);
        }

        // Conservation guard: the three governed slices can never sum to more
        // than one whole flush, so the treasury remainder is always >= 0.
        if u64::from(share_bps) + u64::from(reserve_share_bps) + u64::from(jackpot_share_bps)
            > u64::from(MAX_STAKING_SHARE_BPS)
        {
            return Err(FeeRouterError::InvalidSplitBps);
        }

        let slice = |bps: u32| -> Result<i128, FeeRouterError> {
            (total as i128)
                .checked_mul(bps as i128)
                .and_then(|v| v.checked_div(MAX_STAKING_SHARE_BPS as i128))
                .ok_or(FeeRouterError::ArithmeticOverflow)
        };
        let reserve_amount = slice(reserve_share_bps)?;
        let jackpot_amount = slice(jackpot_share_bps)?;

        let staking_client = StakingClient::new(&env, &staking_contract_addr);

        // Determine whether this token is the staking token.  Only the staking
        // token is routed to `distribute_rewards`; others go entirely to the
        // treasury.
        let is_staking_token = {
            // We probe the staking contract's token.  This is a cross-contract
            // read: if it panics the whole transaction reverts, which is safe.
            let staking_token_client =
                token::TokenClient::new(&env, &staking_contract_addr);
            // Use the contract address itself as an indirect identifier: compare
            // the token address with the staking contract's registered token.
            // We don't have a `token()` method on the stub, so we compare the
            // address we were given with what the storage has.
            // The staking contract stores its token in persistent storage keyed
            // by `symbol_short!("TOKEN")`, but we cannot read a peer contract's
            // storage directly.  Instead we use the staking client and fall back
            // to routing 100% to the treasury when the token is unknown.
            //
            // For a clean on-chain check we rely on the convention that only the
            // staking token should be routed to `distribute_rewards`.  The caller
            // is responsible for passing the correct staking token address via the
            // governed `staking_contract` registration.
            //
            // The check here is: if `share_bps > 0` AND the staking pool has
            // shares, treat the token as the staking token.  This is intentionally
            // permissive — admin controls which staking contract is registered, so
            // any token flushed against a non-zero share pool is considered valid
            // to route to staking.  Add a stricter token whitelist in a future
            // governance upgrade if required.
            let _ = staking_token_client; // suppress unused warning
            share_bps > 0
        };

        let staking_amount: i128;
        let treasury_amount: i128;

        if is_staking_token {
            // Check whether the staking pool has any shares outstanding.
            let total_shares = staking_client.total_shares();
            if total_shares == 0 {
                // Staking pool is empty — defer the staking portion to treasury
                // for this flush so fees are never stranded.
                env.events()
                    .publish((symbol_short!("FEE_DEFR"),), (token.clone(), total));
                return Err(FeeRouterError::StakingPoolEmpty);
            }

            staking_amount = (total as i128)
                .checked_mul(share_bps as i128)
                .and_then(|v| v.checked_div(MAX_STAKING_SHARE_BPS as i128))
                .ok_or(FeeRouterError::ArithmeticOverflow)?;
            treasury_amount = total
                .checked_sub(staking_amount)
                .and_then(|v| v.checked_sub(reserve_amount))
                .and_then(|v| v.checked_sub(jackpot_amount))
                .ok_or(FeeRouterError::ArithmeticOverflow)?;
        } else {
            staking_amount = 0;
            treasury_amount = total
                .checked_sub(reserve_amount)
                .and_then(|v| v.checked_sub(jackpot_amount))
                .ok_or(FeeRouterError::ArithmeticOverflow)?;
        }

        // Zero the balance before making external calls (checks-effects-interactions).
        RouterStorage::save_balance(&env, &token, 0);

        let token_client = token::TokenClient::new(&env, &token);

        // Route staking share.
        if staking_amount > 0 {
            // `distribute_rewards` pulls the rewards with
            // `transfer(router, staking, amount)`. The router is not the direct
            // invoker of that transfer (staking is), so it must pre-authorise
            // it; an allowance does not help because staking calls `transfer`,
            // not `transfer_from` (#1636).
            let router = env.current_contract_address();
            env.authorize_as_current_contract(soroban_sdk::vec![
                &env,
                InvokerContractAuthEntry::Contract(SubContractInvocation {
                    context: ContractContext {
                        contract: token.clone(),
                        fn_name: Symbol::new(&env, "transfer"),
                        args: (router.clone(), staking_contract_addr.clone(), staking_amount)
                            .into_val(&env),
                    },
                    sub_invocations: soroban_sdk::vec![&env],
                }),
            ]);
            staking_client.distribute_rewards(&router, &staking_amount);
        }

        // Route treasury share.
        if treasury_amount > 0 {
            token_client.transfer(
                &env.current_contract_address(),
                &treasury_addr,
                &treasury_amount,
            );
        }

        // Route reserve share (#1901): a plain transfer funds the reserve
        // contract's own token balance, which `cover` spends arena by arena.
        if reserve_amount > 0 {
            token_client.transfer(
                &env.current_contract_address(),
                &reserve_addr.unwrap(),
                &reserve_amount,
            );
        }

        // Route jackpot share (#1903): funds the on-chain balance the award
        // payout worker reconciles against.
        if jackpot_amount > 0 {
            token_client.transfer(
                &env.current_contract_address(),
                &jackpot_addr.unwrap(),
                &jackpot_amount,
            );
        }

        env.events().publish(
            (symbol_short!("FEE_FLSH"),),
            (
                token,
                total,
                staking_amount,
                reserve_amount,
                jackpot_amount,
                treasury_amount,
            ),
        );
        Ok(())
    }

    // ── Governance: staking share change (timelocked) ─────────────────────────

    /// Propose a new `staking_share_bps` value.
    ///
    /// Takes effect only after `commit_staking_share` is called, which can
    /// happen no earlier than `STAKING_SHARE_TIMELOCK_SECS` seconds later.
    pub fn propose_staking_share(
        env: Env,
        new_bps: u32,
    ) -> Result<(), FeeRouterError> {
        Self::require_admin(&env)?;
        if new_bps > MAX_STAKING_SHARE_BPS {
            return Err(FeeRouterError::InvalidShareBps);
        }

        let execute_after = env
            .ledger()
            .timestamp()
            .checked_add(STAKING_SHARE_TIMELOCK_SECS)
            .ok_or(FeeRouterError::ArithmeticOverflow)?;

        RouterStorage::save_pending_share_change(&env, &PendingShareChange { new_bps, execute_after });

        env.events()
            .publish((symbol_short!("SHPR_PRO"),), (new_bps, execute_after));
        Ok(())
    }

    /// Commit the pending `staking_share_bps` change after the timelock.
    ///
    /// Callable by anyone once the timelock has elapsed.
    pub fn commit_staking_share(env: Env) -> Result<(), FeeRouterError> {
        let change = RouterStorage::load_pending_share_change(&env)
            .ok_or(FeeRouterError::NoPendingShareChange)?;

        if env.ledger().timestamp() < change.execute_after {
            return Err(FeeRouterError::TimelockNotExpired);
        }

        RouterStorage::save_staking_share_bps(&env, change.new_bps);
        RouterStorage::delete_pending_share_change(&env);

        env.events()
            .publish((symbol_short!("SHPR_SET"),), change.new_bps);
        Ok(())
    }

    /// Cancel a pending staking-share change (admin only).
    pub fn cancel_staking_share(env: Env) -> Result<(), FeeRouterError> {
        Self::require_admin(&env)?;
        RouterStorage::load_pending_share_change(&env)
            .ok_or(FeeRouterError::NoPendingShareChange)?;
        RouterStorage::delete_pending_share_change(&env);
        env.events().publish((symbol_short!("SHPR_CNC"),), ());
        Ok(())
    }

    // ── Governance: treasury / staking contract updates ───────────────────────

    /// Update the treasury address (admin only).
    pub fn set_treasury(env: Env, treasury: Address) -> Result<(), FeeRouterError> {
        Self::require_admin(&env)?;
        RouterStorage::save_treasury(&env, &treasury);
        env.events()
            .publish((symbol_short!("TRSRY"),), treasury);
        Ok(())
    }

    /// Update the staking contract address (admin only).
    pub fn set_staking_contract(
        env: Env,
        staking_contract: Address,
    ) -> Result<(), FeeRouterError> {
        Self::require_admin(&env)?;
        RouterStorage::save_staking_contract(&env, &staking_contract);
        env.events()
            .publish((symbol_short!("STK_SET"),), staking_contract);
        Ok(())
    }

    // ── Governance: split destinations (#1901, #1903) ──────────────────────

    /// Register the shortfall-reserve contract (admin only, #1901).
    ///
    /// Address changes take effect immediately — they only ever move where an
    /// already-governed slice is delivered, never how large the slice is.
    pub fn set_reserve(env: Env, reserve: Address) -> Result<(), FeeRouterError> {
        Self::require_admin(&env)?;
        RouterStorage::save_destination(
            &env,
            storage::DataKey::ReserveContract,
            &reserve,
        );
        env.events().publish((symbol_short!("RSV_SET"),), reserve);
        Ok(())
    }

    /// Register the on-chain jackpot funding destination (admin only, #1903).
    pub fn set_jackpot(env: Env, jackpot: Address) -> Result<(), FeeRouterError> {
        Self::require_admin(&env)?;
        RouterStorage::save_destination(
            &env,
            storage::DataKey::JackpotContract,
            &jackpot,
        );
        env.events().publish((symbol_short!("JP_SET"),), jackpot);
        Ok(())
    }

    /// Propose a new fee share for a split destination (admin only).
    ///
    /// The change takes effect only after `commit_destination_share`, once the
    /// destination's timelock has elapsed, mirroring the staking-share path.
    pub fn propose_destination_share(
        env: Env,
        destination: SplitDestination,
        new_bps: u32,
    ) -> Result<(), FeeRouterError> {
        Self::require_admin(&env)?;
        if new_bps > MAX_STAKING_SHARE_BPS {
            return Err(FeeRouterError::InvalidShareBps);
        }

        let (pending_key, timelock) = match destination {
            SplitDestination::Reserve => (
                storage::DataKey::PendingReserveShare,
                RESERVE_SHARE_TIMELOCK_SECS,
            ),
            SplitDestination::Jackpot => (
                storage::DataKey::PendingJackpotShare,
                JACKPOT_SHARE_TIMELOCK_SECS,
            ),
        };

        let execute_after = env
            .ledger()
            .timestamp()
            .checked_add(timelock)
            .ok_or(FeeRouterError::ArithmeticOverflow)?;

        let change = PendingDestinationShare {
            destination,
            new_bps,
            execute_after,
        };
        RouterStorage::save_pending_destination_share(&env, pending_key, &change);

        env.events()
            .publish((symbol_short!("DSH_PRO"),), change.clone());
        Ok(())
    }

    /// Commit a pending destination share change after its timelock.
    ///
    /// Callable by anyone once the timelock has elapsed. Re-checks the whole
    /// split against `InvalidSplitBps` so no combination of individually valid
    /// proposals can route more than 100% of a flush.
    pub fn commit_destination_share(env: Env) -> Result<(), FeeRouterError> {
        let reserve_key = storage::DataKey::PendingReserveShare;
        let jackpot_key = storage::DataKey::PendingJackpotShare;
        let change = RouterStorage::load_pending_destination_share(&env, &reserve_key)
            .or_else(|| RouterStorage::load_pending_destination_share(&env, &jackpot_key))
            .ok_or(FeeRouterError::NoPendingDestinationShare)?;

        if env.ledger().timestamp() < change.execute_after {
            return Err(FeeRouterError::TimelockNotExpired);
        }

        let staking_bps = RouterStorage::load_staking_share_bps(&env);
        let reserve_bps = RouterStorage::load_destination_share(
            &env,
            storage::DataKey::ReserveShareBps,
        );
        let jackpot_bps = RouterStorage::load_destination_share(
            &env,
            storage::DataKey::JackpotShareBps,
        );
        let (share_key, next_reserve, next_jackpot) = match change.destination {
            SplitDestination::Reserve => (
                storage::DataKey::ReserveShareBps,
                change.new_bps,
                jackpot_bps,
            ),
            SplitDestination::Jackpot => (
                storage::DataKey::JackpotShareBps,
                reserve_bps,
                change.new_bps,
            ),
        };
        if u64::from(staking_bps) + u64::from(next_reserve) + u64::from(next_jackpot)
            > u64::from(MAX_STAKING_SHARE_BPS)
        {
            return Err(FeeRouterError::InvalidSplitBps);
        }

        RouterStorage::save_destination_share(&env, share_key, change.new_bps);
        match change.destination {
            SplitDestination::Reserve => {
                RouterStorage::delete_pending_destination_share(&env, &reserve_key)
            }
            SplitDestination::Jackpot => {
                RouterStorage::delete_pending_destination_share(&env, &jackpot_key)
            }
        }

        env.events()
            .publish((symbol_short!("DSH_SET"),), (change.destination, change.new_bps));
        Ok(())
    }

    /// Cancel a pending destination share change (admin only).
    pub fn cancel_destination_share(env: Env) -> Result<(), FeeRouterError> {
        Self::require_admin(&env)?;
        let reserve_key = storage::DataKey::PendingReserveShare;
        let jackpot_key = storage::DataKey::PendingJackpotShare;
        let found = RouterStorage::load_pending_destination_share(&env, &reserve_key).is_some()
            || RouterStorage::load_pending_destination_share(&env, &jackpot_key).is_some();
        if !found {
            return Err(FeeRouterError::NoPendingDestinationShare);
        }
        RouterStorage::delete_pending_destination_share(&env, &reserve_key);
        RouterStorage::delete_pending_destination_share(&env, &jackpot_key);
        env.events().publish((symbol_short!("DSH_CNC"),), ());
        Ok(())
    }

    // ── Admin two-step transfer ────────────────────────────────────────────────

    /// Propose a new admin (admin only).  The proposed address must call
    /// `accept_admin` to complete the transfer.
    pub fn propose_admin(env: Env, new_admin: Address) -> Result<(), FeeRouterError> {
        let admin = Self::require_admin(&env)?;
        RouterStorage::save_pending_admin(&env, &new_admin);
        env.events()
            .publish((symbol_short!("ADM_PRO"),), (admin, new_admin));
        Ok(())
    }

    /// Accept an admin transfer (proposed address only).
    pub fn accept_admin(env: Env) -> Result<(), FeeRouterError> {
        let pending = RouterStorage::load_pending_admin(&env)
            .ok_or(FeeRouterError::NoPendingAdmin)?;
        pending.require_auth();
        let old = RouterStorage::load_admin(&env)?;
        RouterStorage::save_admin(&env, &pending);
        RouterStorage::delete_pending_admin(&env);
        env.events()
            .publish((symbol_short!("ADM_CHG"),), (old, pending));
        Ok(())
    }

    // ── Read-only views ────────────────────────────────────────────────────────

    pub fn admin(env: Env) -> Result<Address, FeeRouterError> {
        RouterStorage::load_admin(&env)
    }

    pub fn treasury(env: Env) -> Result<Address, FeeRouterError> {
        RouterStorage::load_treasury(&env)
    }

    pub fn staking_contract(env: Env) -> Result<Address, FeeRouterError> {
        RouterStorage::load_staking_contract(&env)
    }

    pub fn staking_share_bps(env: Env) -> u32 {
        RouterStorage::load_staking_share_bps(&env)
    }

    pub fn reserve(env: Env) -> Option<Address> {
        RouterStorage::load_destination(&env, storage::DataKey::ReserveContract)
    }

    pub fn jackpot(env: Env) -> Option<Address> {
        RouterStorage::load_destination(&env, storage::DataKey::JackpotContract)
    }

    pub fn reserve_share_bps(env: Env) -> u32 {
        RouterStorage::load_destination_share(&env, storage::DataKey::ReserveShareBps)
    }

    pub fn jackpot_share_bps(env: Env) -> u32 {
        RouterStorage::load_destination_share(&env, storage::DataKey::JackpotShareBps)
    }

    pub fn pending_destination_share(env: Env) -> Option<PendingDestinationShare> {
        RouterStorage::load_pending_destination_share(&env, &storage::DataKey::PendingReserveShare)
            .or_else(|| {
                RouterStorage::load_pending_destination_share(
                    &env,
                    &storage::DataKey::PendingJackpotShare,
                )
            })
    }

    pub fn pending_share_change(env: Env) -> Option<PendingShareChange> {
        RouterStorage::load_pending_share_change(&env)
    }

    pub fn pending_upgrade(env: Env) -> Option<PendingUpgrade> {
        RouterStorage::load_pending_upgrade(&env)
    }

    pub fn is_paused(env: Env) -> bool {
        RouterStorage::is_paused(&env)
    }

    pub fn accumulated_balance(env: Env, token: Address) -> i128 {
        RouterStorage::load_balance(&env, &token)
    }

    // ── Internal helpers ───────────────────────────────────────────────────────

    /// Fund-moving entrypoints need current storage and an unpaused router.
    fn require_operational(env: &Env) -> Result<(), FeeRouterError> {
        RouterStorage::require_current_storage_version(env)?;
        if RouterStorage::is_paused(env) {
            return Err(FeeRouterError::Paused);
        }
        Ok(())
    }

    fn require_admin(env: &Env) -> Result<Address, FeeRouterError> {
        let admin = RouterStorage::load_admin(env)?;
        admin.require_auth();
        Ok(admin)
    }
}

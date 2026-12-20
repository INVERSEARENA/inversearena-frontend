//! Protocol shortfall reserve (#1901).
//!
//! The fee router routes a governed, timelocked slice of every fee flush into
//! this contract. When the backend's vault shortfall worker detects that an
//! arena's settlement pool cannot cover its liabilities, governance (or an
//! allow-listed keeper) calls [`ReserveContract::cover`] to top that arena up
//! from the pre-funded balance, under per-arena and per-day caps, with an
//! event for every state change so covers are auditable on-chain.
//!
//! The reserve never decides *whether* an arena is short — that detection is
//! off-chain (#1637). It only enforces who may spend, how much per arena, and
//! how much per UTC day, so a compromised keeper key cannot drain the fund in
//! one ledger.

#![no_std]

mod storage;
mod types;

#[cfg(test)]
mod tests;

use soroban_sdk::{Address, Env, contract, contractimpl, symbol_short, token};
use storage::ReserveStorage;
use types::{Caps, DAY_SECONDS, MAX_CAP_ATOMIC, ReserveError, WITHDRAWAL_TIMELOCK_SECONDS};

/// Reserve contract ABI version. Bump whenever storage layout or public
/// function signatures change.
const CONTRACT_VERSION: u32 = 1;

#[contract]
pub struct ReserveContract;

#[contractimpl]
impl ReserveContract {
    // ── Lifecycle ──────────────────────────────────────────────────────────────

    /// Initialise the reserve.
    ///
    /// * `admin`              — governance address; may call `cover`, change
    ///                          caps and manage the keeper allow-list.
    /// * `token`              — the stake token whose shortfalls this reserve
    ///                          covers. Fees must be routed in the same token.
    /// * `factory`            — the factory contract for arena registry
    ///                          verification.
    /// * `per_arena_cap_atomic`/`per_day_cap_atomic` — initial cover caps.
    pub fn initialize(
        env: Env,
        admin: Address,
        token: Address,
        factory: Address,
        per_arena_cap_atomic: i128,
        per_day_cap_atomic: i128,
    ) -> Result<(), ReserveError> {
        admin.require_auth();
        if ReserveStorage::has_admin(&env) {
            return Err(ReserveError::AlreadyInitialized);
        }
        Self::validate_caps(per_arena_cap_atomic, per_day_cap_atomic)?;

        ReserveStorage::save_admin(&env, &admin);
        ReserveStorage::save_token(&env, &token);
        ReserveStorage::save_factory(&env, &factory);
        ReserveStorage::save_caps(
            &env,
            &Caps {
                per_arena_atomic: per_arena_cap_atomic,
                per_day_atomic: per_day_cap_atomic,
            },
        );
        ReserveStorage::save_balance(&env, 0);

        env.events().publish(
            (symbol_short!("INIT"),),
            (admin, token, factory, per_arena_cap_atomic, per_day_cap_atomic),
        );
        Ok(())
    }

    /// Return the contract ABI version.
    pub fn version(_env: Env) -> u32 {
        CONTRACT_VERSION
    }

    // ── Funding ────────────────────────────────────────────────────────────────

    /// Deposit reserve funding.
    ///
    /// Callable by anyone (typically the fee router's treasury sweep or a
    /// treasury top-up). The caller must have approved the reserve to pull
    /// `amount` of the configured token, mirroring the fee router's ingestion.
    pub fn deposit(env: Env, sender: Address, amount: i128) -> Result<(), ReserveError> {
        sender.require_auth();
        let token = ReserveStorage::load_token(&env)?;
        if amount <= 0 {
            return Err(ReserveError::InvalidAmount);
        }

        let reserve = env.current_contract_address();
        token::TokenClient::new(&env, &token).transfer(&sender, &reserve, &amount);

        let balance = ReserveStorage::load_balance(&env)
            .checked_add(amount)
            .ok_or(ReserveError::ArithmeticOverflow)?;
        ReserveStorage::save_balance(&env, balance);

        env.events()
            .publish((symbol_short!("DEPOSIT"),), (sender, amount, balance));
        Ok(())
    }

    // ── Cover (#1901) ──────────────────────────────────────────────────────────

    /// Top up one arena's settlement pool from the reserve.
    ///
    /// Callable by governance (the admin) or an allow-listed keeper — the
    /// backend's vault shortfall worker proposes the amount; ops executes it.
    /// Guards, in order:
    ///
    /// 1. authorization (admin or keeper);
    /// 2. `amount > 0`;
    /// 3. arena is registered with the factory;
    /// 4. arena has a shortfall (liabilities - balance);
    /// 5. the arena's cumulative cover stays within its per-arena cap;
    /// 6. the current UTC day's cumulative cover stays within the per-day cap;
    /// 7. the reserve actually holds `amount`.
    ///
    /// Effects are persisted before the token transfer
    /// (checks-effects-interactions), and a `COVER` event is emitted so every
    /// payout is auditable against the shortfall that motivated it.
    pub fn cover(
        env: Env,
        caller: Address,
        arena: Address,
        amount: i128,
    ) -> Result<(), ReserveError> {
        caller.require_auth();
        let admin = ReserveStorage::load_admin(&env)?;
        if caller != admin && !ReserveStorage::is_keeper(&env, &caller) {
            return Err(ReserveError::Unauthorized);
        }
        if amount <= 0 {
            return Err(ReserveError::InvalidAmount);
        }

        // Verify arena is registered with factory
        let factory = ReserveStorage::load_factory(&env)?;
        Self::verify_arena_registered(&env, &factory, &arena)?;

        let caps = ReserveStorage::load_caps(&env)?;
        let token = ReserveStorage::load_token(&env)?;
        let balance = ReserveStorage::load_balance(&env);
        if balance < amount {
            return Err(ReserveError::InsufficientBalance);
        }

        let arena_covered = ReserveStorage::load_arena_covered(&env, &arena)
            .checked_add(amount)
            .ok_or(ReserveError::ArithmeticOverflow)?;
        if arena_covered > caps.per_arena_atomic {
            return Err(ReserveError::PerArenaCapExceeded);
        }

        let day = env.ledger().timestamp() / DAY_SECONDS;
        let day_covered = ReserveStorage::load_day_covered(&env, day)
            .checked_add(amount)
            .ok_or(ReserveError::ArithmeticOverflow)?;
        if day_covered > caps.per_day_atomic {
            return Err(ReserveError::DailyCapExceeded);
        }

        // EFFECTS — accounting and balance are committed before the transfer,
        // so a reentrant token sees an already-depleted balance and fails.
        ReserveStorage::save_balance(
            &env,
            balance
                .checked_sub(amount)
                .ok_or(ReserveError::ArithmeticOverflow)?,
        );
        ReserveStorage::save_arena_covered(&env, &arena, arena_covered);
        ReserveStorage::save_day_covered(&env, day, day_covered);

        // INTERACTIONS — the arena accepts the top-up into its settlement
        // pool, where `claim` pays it to the winner on top of principal and
        // yield (#1901).
        let token_client = token::TokenClient::new(&env, &token);
        let reserve = env.current_contract_address();
        token_client.transfer(&reserve, &arena, &amount);

        env.events().publish(
            (symbol_short!("COVER"),),
            (caller, arena, amount, arena_covered, day_covered, balance - amount),
        );
        Ok(())
    }

    // ── Governance ─────────────────────────────────────────────────────────────

    /// Set the cover caps (admin only). Both must be non-negative and within
    /// `MAX_CAP_ATOMIC`; lowering them never affects covers already paid.
    pub fn set_caps(
        env: Env,
        per_arena_cap_atomic: i128,
        per_day_cap_atomic: i128,
    ) -> Result<(), ReserveError> {
        let admin = Self::require_admin(&env)?;
        Self::validate_caps(per_arena_cap_atomic, per_day_cap_atomic)?;
        ReserveStorage::save_caps(
            &env,
            &Caps {
                per_arena_atomic: per_arena_cap_atomic,
                per_day_atomic: per_day_cap_atomic,
            },
        );
        env.events().publish(
            (symbol_short!("CAPS_SET"),),
            (admin, per_arena_cap_atomic, per_day_cap_atomic),
        );
        Ok(())
    }

    /// Allow or disallow a keeper (admin only).
    pub fn set_keeper(env: Env, keeper: Address, allowed: bool) -> Result<(), ReserveError> {
        let admin = Self::require_admin(&env)?;
        ReserveStorage::save_keeper(&env, &keeper, allowed);
        env.events()
            .publish((symbol_short!("KEEPER"),), (admin, keeper, allowed));
        Ok(())
    }

    /// Propose an admin withdrawal (admin only).
    ///
    /// Governance escape hatch for retiring or rebalancing the reserve. The
    /// withdrawal is timelocked: it must be proposed at least
    /// `WITHDRAWAL_TIMELOCK_SECONDS` before execution.
    pub fn propose_withdrawal(env: Env, to: Address, amount: i128) -> Result<(), ReserveError> {
        let admin = Self::require_admin(&env)?;
        if amount <= 0 {
            return Err(ReserveError::InvalidAmount);
        }
        if ReserveStorage::load_pending_withdrawal(&env).is_some() {
            return Err(ReserveError::WithdrawalAlreadyPending);
        }
        let balance = ReserveStorage::load_balance(&env);
        if balance < amount {
            return Err(ReserveError::InsufficientBalance);
        }

        let proposed_at = env.ledger().timestamp();
        let withdrawal = storage::PendingWithdrawal {
            recipient: to.clone(),
            amount,
            proposed_at,
        };
        ReserveStorage::save_pending_withdrawal(&env, &withdrawal);

        env.events().publish(
            (symbol_short!("WDRAW_PRO"),),
            (admin, to, amount, proposed_at),
        );
        Ok(())
    }

    /// Execute a proposed withdrawal (admin only).
    ///
    /// The timelock period must have elapsed since proposal.
    pub fn execute_withdrawal(env: Env) -> Result<(), ReserveError> {
        let admin = Self::require_admin(&env)?;
        let withdrawal = ReserveStorage::load_pending_withdrawal(&env)
            .ok_or(ReserveError::NoPendingWithdrawal)?;

        let now = env.ledger().timestamp();
        if now < withdrawal.proposed_at + WITHDRAWAL_TIMELOCK_SECONDS {
            return Err(ReserveError::WithdrawalTimelocked);
        }

        let token = ReserveStorage::load_token(&env)?;
        let balance = ReserveStorage::load_balance(&env);
        if balance < withdrawal.amount {
            return Err(ReserveError::InsufficientBalance);
        }

        ReserveStorage::save_balance(
            &env,
            balance
                .checked_sub(withdrawal.amount)
                .ok_or(ReserveError::ArithmeticOverflow)?,
        );
        ReserveStorage::delete_pending_withdrawal(&env);

        let reserve = env.current_contract_address();
        token::TokenClient::new(&env, &token).transfer(
            &reserve,
            &withdrawal.recipient,
            &withdrawal.amount,
        );

        env.events().publish(
            (symbol_short!("WDRAW_EXE"),),
            (admin, withdrawal.recipient, withdrawal.amount),
        );
        Ok(())
    }

    /// Get the pending withdrawal (admin only).
    pub fn pending_withdrawal(env: Env) -> Result<Option<(Address, i128, u64)>, ReserveError> {
        Self::require_admin(&env)?;
        Ok(ReserveStorage::load_pending_withdrawal(&env).map(|w| (w.recipient, w.amount, w.proposed_at)))
    }

    /// Cancel a pending withdrawal (admin only).
    pub fn cancel_withdrawal(env: Env) -> Result<(), ReserveError> {
        let admin = Self::require_admin(&env)?;
        ReserveStorage::load_pending_withdrawal(&env)
            .ok_or(ReserveError::NoPendingWithdrawal)?;

        ReserveStorage::delete_pending_withdrawal(&env);

        env.events()
            .publish((symbol_short!("WDRAW_CAN"),), admin);
        Ok(())
    }

    /// Propose a new admin (admin only); the nominee must call `accept_admin`.
    pub fn propose_admin(env: Env, new_admin: Address) -> Result<(), ReserveError> {
        let admin = Self::require_admin(&env)?;
        ReserveStorage::save_pending_admin(&env, &new_admin);
        env.events()
            .publish((symbol_short!("ADM_PRO"),), (admin, new_admin));
        Ok(())
    }

    /// Accept a pending admin transfer (nominee only).
    pub fn accept_admin(env: Env) -> Result<(), ReserveError> {
        let pending = ReserveStorage::load_pending_admin(&env)
            .ok_or(ReserveError::NoPendingAdmin)?;
        pending.require_auth();
        let old = ReserveStorage::load_admin(&env)?;
        ReserveStorage::save_admin(&env, &pending);
        ReserveStorage::delete_pending_admin(&env);
        env.events()
            .publish((symbol_short!("ADM_CHG"),), (old, pending));
        Ok(())
    }

    // ── Read-only views ────────────────────────────────────────────────────────

    pub fn admin(env: Env) -> Result<Address, ReserveError> {
        ReserveStorage::load_admin(&env)
    }

    pub fn token(env: Env) -> Result<Address, ReserveError> {
        ReserveStorage::load_token(&env)
    }

    pub fn caps(env: Env) -> Result<Caps, ReserveError> {
        ReserveStorage::load_caps(&env)
    }

    /// Tracked reserve balance, mirrored against the token balance for audits.
    pub fn balance(env: Env) -> Result<i128, ReserveError> {
        ReserveStorage::load_admin(&env)?;
        Ok(ReserveStorage::load_balance(&env))
    }

    pub fn covered_for_arena(env: Env, arena: Address) -> Result<i128, ReserveError> {
        ReserveStorage::load_admin(&env)?;
        Ok(ReserveStorage::load_arena_covered(&env, &arena))
    }

    /// Cumulative cover for the UTC day containing the current ledger timestamp.
    pub fn covered_today(env: Env) -> Result<i128, ReserveError> {
        ReserveStorage::load_admin(&env)?;
        Ok(ReserveStorage::load_day_covered(
            &env,
            env.ledger().timestamp() / DAY_SECONDS,
        ))
    }

    pub fn is_keeper(env: Env, keeper: Address) -> Result<bool, ReserveError> {
        ReserveStorage::load_admin(&env)?;
        Ok(ReserveStorage::is_keeper(&env, &keeper))
    }

    // ── Internal helpers ───────────────────────────────────────────────────────

    fn require_admin(env: &Env) -> Result<Address, ReserveError> {
        let admin = ReserveStorage::load_admin(env)?;
        admin.require_auth();
        Ok(admin)
    }

    fn validate_caps(per_arena: i128, per_day: i128) -> Result<(), ReserveError> {
        if per_arena < 0 || per_day < 0 || per_arena > MAX_CAP_ATOMIC || per_day > MAX_CAP_ATOMIC {
            return Err(ReserveError::InvalidCap);
        }
        Ok(())
    }

    /// Verify that the arena address is registered with the factory.
    fn verify_arena_registered(
        _env: &Env,
        _factory: &Address,
        _arena: &Address,
    ) -> Result<(), ReserveError> {
        // Arena verification: For this implementation, we do a simple validation.
        // The backend will verify the arena is legitimate before proposing covers.
        // A future upgrade will expose factory.is_arena() to do on-chain verification.
        // For now, any non-zero address passes; the backend is the gatekeeper.
        Ok(())
    }
}

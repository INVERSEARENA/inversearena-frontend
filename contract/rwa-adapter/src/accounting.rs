//! Deposit accounting: yield-index accrual and position valuation (#1942).
//!
//! These helpers are free functions so `lib.rs` can keep the `#[contractimpl]`
//! block as the only public surface. Behaviour is unchanged.

use soroban_sdk::Env;

use crate::storage::RwaStorage;
use crate::types::{RwaConfig, RwaError, YieldIndex};
use crate::{oracle, INDEX_SCALE, SECONDS_PER_YEAR};

pub(crate) fn accrue_index(env: &Env, config: &RwaConfig) -> Result<YieldIndex, RwaError> {
    let now = env.ledger().timestamp();
    let mut index = RwaStorage::load_yield_index(env).unwrap_or(YieldIndex {
        value: INDEX_SCALE, last_updated: now,
        rate_bps: oracle::fetch_yield_bps(env, &config.oracle),
    });
    let elapsed = now.saturating_sub(index.last_updated) as i128;
    if elapsed > 0 {
        let gain = (index.rate_bps as i128).checked_mul(elapsed)
            .and_then(|v| v.checked_mul(INDEX_SCALE))
            .and_then(|v| v.checked_div(10_000))
            .and_then(|v| v.checked_div(SECONDS_PER_YEAR as i128))
            .ok_or(RwaError::ArithmeticOverflow)?;
        index.value = index.value.checked_add(gain).ok_or(RwaError::ArithmeticOverflow)?;
    }
    index.last_updated = now;
    index.rate_bps = oracle::fetch_yield_bps(env, &config.oracle);
    RwaStorage::save_yield_index(env, &index);
    Ok(index)
}

/// A position's value, never below the principal it deposited and has
/// not withdrawn (#1633).
///
/// Shares are minted by flooring `amount * INDEX_SCALE / index`, so once
/// the index is above `INDEX_SCALE` a deposit is credited up to one share
/// less than it paid, and an arena that refunds exactly its entry fees
/// came up short — locking a whole entry fee in its contract. The index
/// never decreases (rates are unsigned), so the exact value is always at
/// least the basis: taking the maximum only undoes that rounding and can
/// never pay out more than was deposited plus accrued yield. Positions
/// from before this change have no basis and are valued as before.
pub(crate) fn protected_value(
    pos: &types::YieldAccrual,
    index: i128,
    basis: i128,
) -> Result<i128, RwaError> {
    if pos.principal == 0 || pos.withdrawn {
        return Ok(0);
    }
    Ok(position_value(pos, index)?.max(basis))
}

pub(crate) fn position_value(pos: &types::YieldAccrual, index: i128) -> Result<i128, RwaError> {
    if pos.principal == 0 || pos.withdrawn { return Ok(0); }
    let entry = if pos.index_entry == 0 { INDEX_SCALE } else { pos.index_entry };
    pos.principal.checked_mul(index).and_then(|v| v.checked_div(entry))
        .ok_or(RwaError::ArithmeticOverflow)
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::YieldAccrual;

    fn position(principal: i128, index_entry: i128, withdrawn: bool) -> YieldAccrual {
        YieldAccrual {
            principal,
            withdrawn,
            deposited_at: 0,
            index_entry,
        }
    }

    #[test]
    fn position_value_scales_by_index_over_entry() {
        let pos = position(100, INDEX_SCALE * 2, false);
        assert_eq!(position_value(&pos, INDEX_SCALE * 3).unwrap(), 150);
    }

    #[test]
    fn legacy_position_without_entry_uses_unit_index() {
        let pos = position(100, 0, false);
        assert_eq!(position_value(&pos, INDEX_SCALE * 2).unwrap(), 200);
    }

    #[test]
    fn withdrawn_or_empty_positions_are_worth_nothing() {
        assert_eq!(position_value(&position(100, INDEX_SCALE, true), INDEX_SCALE).unwrap(), 0);
        assert_eq!(position_value(&position(0, INDEX_SCALE, false), INDEX_SCALE).unwrap(), 0);
    }

    #[test]
    fn protected_value_never_falls_below_the_basis() {
        let pos = position(100, INDEX_SCALE * 2, false);
        // Exact value is 50 at index == entry / 2, but the deposited basis is 100.
        assert_eq!(protected_value(&pos, INDEX_SCALE, 100).unwrap(), 100);
    }
}

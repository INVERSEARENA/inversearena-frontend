# Staking and payout safety boundaries

Payout planning must read the contract's daily cap and current outflow before
each submission. When the remaining capacity is zero, the payout should be
represented as deferred for the next UTC window rather than retried in a loop.
The planner helper rejects negative cap values and saturates exhausted capacity
at zero.

APR history should be derived from indexed reward periods and labelled as an
estimate when projected. Claimable-yield responses should identify source,
contract, asset, and ledger. Clan-match eligibility and settlement must remain
membership-checked and idempotent.

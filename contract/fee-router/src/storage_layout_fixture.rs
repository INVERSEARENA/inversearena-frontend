//! Storage-layout fixture for upgrade safety (#1532, #1887).
//!
//! `contract/fixtures/storage-layout/fee-router-v1.json` records the XDR of
//! every storage key and of a sample of every stored value. A mismatch means
//! upgraded code could not find or decode a deployed router's data, including
//! the accumulated balances. See `contract/docs/STORAGE_LAYOUT_FIXTURES.md`.

#![cfg(test)]

extern crate std;

use crate::storage::{CURRENT_STORAGE_VERSION, DataKey};
use crate::types::{PendingDestinationShare, PendingShareChange, PendingUpgrade, SplitDestination};
use soroban_sdk::xdr::ToXdr;
use soroban_sdk::{Address, BytesN, Env, IntoVal, Val};
use std::{format, string::String, vec, vec::Vec};

const FIXTURE: &str = include_str!("../../fixtures/storage-layout/fee-router-v1.json");
const ADDRESS: &str = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM";

fn hex(env: &Env, value: impl IntoVal<Env, Val>) -> String {
    let value: Val = value.into_val(env);
    value.to_xdr(env).iter().map(|byte| format!("{byte:02x}")).collect()
}

/// `(name, key, value)` for every entry the router persists.
fn entries(env: &Env) -> Vec<(&'static str, String, String)> {
    let address = Address::from_str(env, ADDRESS);
    let share = PendingShareChange { new_bps: 2_500, execute_after: 1_730_000_000 };
    let upgrade = PendingUpgrade {
        wasm_hash: BytesN::from_array(env, &[7; 32]),
        execute_after: 1_730_000_000,
    };
    let destination_share = |destination| PendingDestinationShare {
        destination,
        new_bps: 1_000,
        execute_after: 1_730_000_000,
    };
    vec![
        ("Admin", hex(env, DataKey::Admin), hex(env, address.clone())),
        ("PendingAdmin", hex(env, DataKey::PendingAdmin), hex(env, address.clone())),
        ("StakingContract", hex(env, DataKey::StakingContract), hex(env, address.clone())),
        ("Treasury", hex(env, DataKey::Treasury), hex(env, address.clone())),
        ("StakingShareBps", hex(env, DataKey::StakingShareBps), hex(env, 5_000u32)),
        ("PendingShareChange", hex(env, DataKey::PendingShareChange), hex(env, share)),
        ("Balance", hex(env, DataKey::Balance(address.clone())), hex(env, 1_000_000i128)),
        ("ReserveContract", hex(env, DataKey::ReserveContract), hex(env, address.clone())),
        ("ReserveShareBps", hex(env, DataKey::ReserveShareBps), hex(env, 2_000u32)),
        ("PendingReserveShare", hex(env, DataKey::PendingReserveShare), hex(env, destination_share(SplitDestination::Reserve))),
        ("JackpotContract", hex(env, DataKey::JackpotContract), hex(env, address)),
        ("JackpotShareBps", hex(env, DataKey::JackpotShareBps), hex(env, 1_000u32)),
        ("PendingJackpotShare", hex(env, DataKey::PendingJackpotShare), hex(env, destination_share(SplitDestination::Jackpot))),
        ("StorageVersion", hex(env, DataKey::StorageVersion), hex(env, CURRENT_STORAGE_VERSION)),
        ("Paused", hex(env, DataKey::Paused), hex(env, true)),
        ("PendingUpgrade", hex(env, DataKey::PendingUpgrade), hex(env, upgrade)),
    ]
}

/// Compile-time reminder to extend `entries` when a key is added.
#[allow(dead_code)]
fn every_key_is_listed(key: DataKey) {
    match key {
        DataKey::Admin
        | DataKey::PendingAdmin
        | DataKey::StakingContract
        | DataKey::Treasury
        | DataKey::StakingShareBps
        | DataKey::PendingShareChange
        | DataKey::Balance(_)
        | DataKey::ReserveContract
        | DataKey::ReserveShareBps
        | DataKey::PendingReserveShare
        | DataKey::JackpotContract
        | DataKey::JackpotShareBps
        | DataKey::PendingJackpotShare
        | DataKey::StorageVersion
        | DataKey::Paused
        | DataKey::PendingUpgrade => {}
    }
}

#[test]
fn storage_layout_matches_the_fixture() {
    let env = Env::default();
    for (name, key, value) in entries(&env) {
        let entry = format!(
            "{{\n      \"name\": \"DataKey::{name}\",\n      \"storage_class\": \"persistent\",\n      \"key_xdr_hex\": \"{key}\",\n      \"value_xdr_hex\": \"{value}\"\n    }}"
        );
        assert!(FIXTURE.contains(&entry), "layout of {name} changed; candidate entry:\n{entry}");
    }
    assert!(FIXTURE.contains(&format!("\"storage_version\": {CURRENT_STORAGE_VERSION},")));
}

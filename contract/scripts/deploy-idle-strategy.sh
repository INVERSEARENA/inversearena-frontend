#!/usr/bin/env bash
# Deploy an idle-strategy instance, bind it to its vault and token, and record
# the binding in the deployment manifest (#1882).
#
# The constructor stores ADMIN in the deployment transaction, and `initialize`
# only accepts that admin, so nobody can initialize the instance first. The
# binding is read back from the chain before the manifest is written.
#
# Run from the contract/ workspace root after building the WASM:
#   cargo build -p idle-strategy --target wasm32v1-none --release
#
# Usage:
#   ./scripts/deploy-idle-strategy.sh --vault <C...> --token <C...> \
#       [--network testnet|mainnet] [--source <identity>] [--manifest <path>]
#
#   --vault   rwa-adapter that will own the strategy (its only depositor)
#   --token   stake token; must be the adapter's own stake token
#   --source  Stellar CLI identity that deploys and becomes the admin
set -euo pipefail

NETWORK="${NETWORK:-testnet}"
SOURCE="${SOURCE:-deployer}"
MANIFEST="${MANIFEST:-deployment-manifest.json}"
VAULT=""
TOKEN=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --vault)    VAULT="$2";    shift 2 ;;
    --token)    TOKEN="$2";    shift 2 ;;
    --network)  NETWORK="$2";  shift 2 ;;
    --source)   SOURCE="$2";   shift 2 ;;
    --manifest) MANIFEST="$2"; shift 2 ;;
    *) echo "Unknown flag: $1" >&2; exit 1 ;;
  esac
done

if [[ "$NETWORK" != "testnet" && "$NETWORK" != "mainnet" ]]; then
  echo "Error: --network must be 'testnet' or 'mainnet'" >&2
  exit 1
fi
for name in VAULT TOKEN; do
  if [[ ! "${!name}" =~ ^C[A-Z2-7]{55}$ ]]; then
    echo "Error: --${name,,} must be a contract id (C...)" >&2
    exit 1
  fi
done
for tool in stellar jq sha256sum; do
  if ! command -v "$tool" &>/dev/null; then
    echo "Error: $tool not found." >&2
    exit 1
  fi
done
if [[ ! -f "$MANIFEST" ]]; then
  echo "Error: manifest not found at $MANIFEST" >&2
  exit 1
fi
if [[ "$(jq -r '.network' "$MANIFEST")" != "$NETWORK" ]]; then
  echo "Error: $MANIFEST is not a $NETWORK manifest" >&2
  exit 1
fi

WASM=""
for candidate in \
  target/wasm32v1-none/release/idle_strategy.optimized.wasm \
  target/wasm32v1-none/release/idle_strategy.wasm; do
  if [[ -f "$candidate" ]]; then WASM="$candidate"; break; fi
done
if [[ -z "$WASM" ]]; then
  echo "Error: idle_strategy.wasm not found. Build it first (see the header)." >&2
  exit 1
fi

ADMIN=$(stellar keys address "$SOURCE")
NET=(--source "$SOURCE" --network "$NETWORK")

# The adapter's token is what it will transfer in. Same token, same decimals.
ADAPTER_TOKEN=$(stellar contract invoke --id "$VAULT" "${NET[@]}" --send=no -- config | jq -r '.stake_token')
if [[ "$ADAPTER_TOKEN" != "$TOKEN" ]]; then
  echo "Error: vault $VAULT uses stake token $ADAPTER_TOKEN, not $TOKEN" >&2
  exit 1
fi

echo "Deploying $WASM (admin $ADMIN) ..."
ID=$(stellar contract deploy --wasm "$WASM" "${NET[@]}" -- --admin "$ADMIN")
echo "Contract ID: $ID"

echo "Binding vault and token ..."
stellar contract invoke --id "$ID" "${NET[@]}" --send=yes -- \
  initialize --admin "$ADMIN" --vault "$VAULT" --token "$TOKEN"

read_address() {
  stellar contract invoke --id "$ID" "${NET[@]}" --send=no -- "$1" | tr -d '"'
}
if [[ "$(read_address vault)" != "$VAULT" || "$(read_address token)" != "$TOKEN" ]]; then
  echo "Error: on-chain binding of $ID does not match; do not register it." >&2
  exit 1
fi

TMP=$(mktemp)
trap 'rm -f "$TMP"' EXIT
jq --arg id "$ID" --arg hash "$(sha256sum "$WASM" | awk '{print $1}')" \
   --arg admin "$ADMIN" --arg vault "$VAULT" --arg token "$TOKEN" \
   '.contracts.idle_strategy = {
      id: $id, wasmHash: $hash, abiVersion: "1.0.0",
      methods: ["initialize", "deposit", "withdraw", "total_assets"],
      binding: { admin: $admin, vault: $vault, token: $token }
    }' "$MANIFEST" > "$TMP"
cat "$TMP" > "$MANIFEST"

echo "Recorded idle_strategy and its vault binding in $MANIFEST"
echo "Next: approve $ID on the factory, then call add_strategy on $VAULT."

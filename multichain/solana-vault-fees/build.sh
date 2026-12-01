#!/usr/bin/env bash
set -euo pipefail
cd /root/NOID/reserve-multichain/solana-vault-fees
profile="${1:?mainnet or devnet required}"
case "$profile" in
mainnet) genesis=5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d; features=wide-transport ;;
devnet) genesis=EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG; features=wide-transport,devnet-assets ;;
*) exit 2 ;;
esac
export RUSTUP_HOME=/root/NOID/tools/rustup
export CARGO_HOME=/root/NOID/tools/cargo
export PATH="/root/NOID/tools/cargo/bin:/root/NOID/reserve-mainnet/sbf-tools/bin:$PATH"
export CARGO_TARGET_DIR=/root/NOID/reserve-multichain/streaming-mainnet/target
export PARANO1DX_SOLANA_NETWORK_HEX="$(printf '%s' "NOID-Reserve/v2/network/SOL/$genesis" | sha256sum | cut -d' ' -f1)"
cargo-build-sbf --arch v0 --manifest-path source/solana/Cargo.toml --tools-version v1.58 --features "$features" --sbf-out-dir "results/$profile" -- --locked

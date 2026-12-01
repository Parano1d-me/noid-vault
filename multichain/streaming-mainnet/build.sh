#!/usr/bin/env bash
set -euo pipefail
cd /root/NOID/reserve-multichain/streaming-mainnet
export RUSTUP_HOME=/root/NOID/tools/rustup
export CARGO_HOME=/root/NOID/tools/cargo
export PATH="/root/NOID/tools/cargo/bin:/root/NOID/reserve-mainnet/sbf-tools/bin:$PATH"
export CARGO_TARGET_DIR=/root/NOID/reserve-multichain/streaming-mainnet/target
export PARANO1DX_SOLANA_NETWORK_HEX="$(printf '%s' NOID-Reserve/v2/network/SOL/5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d | sha256sum | cut -d' ' -f1)"
cargo-build-sbf --arch v0 --manifest-path source/solana/Cargo.toml --tools-version v1.58 --features wide-transport --sbf-out-dir results -- --locked

#!/usr/bin/env bash
set -euo pipefail
phone=$(cd "$(dirname "$0")" && pwd)
build=/root/NOID/native-wallet-build
revision=139921c901055a70b61831c3fcde4c440599cfb6
mkdir -p "$build"
if [ ! -d "$build/android/.git" ]; then
  git clone https://github.com/noidwallet/noid-wallet "$build/android"
fi
cd "$build/android"
git checkout --detach "$revision"
git diff --exit-code "$revision" -- core/src core/Cargo.toml core/Cargo.lock
cp "$phone/reserve_native.rs" "$phone/reserve_verify.rs" "$phone/reserve_tx_tree.rs" core/examples/
cd core
export CARGO_HOME=/root/NOID/tools/cargo RUSTUP_HOME=/root/NOID/tools/rustup
export PATH="$CARGO_HOME/bin:$PATH"
cargo +1.96.0 build --locked --release --target wasm32-wasip1 --example reserve_native
cargo +1.96.0 build --locked --release --example reserve_verify
CARGO_TARGET_DIR="$build/target-simd" RUSTFLAGS="-C target-feature=+simd128" \
  cargo +1.96.0 build --locked --release --target wasm32-wasip1 --example reserve_native
cp "$build/target-simd/wasm32-wasip1/release/examples/reserve_native.wasm" "$phone/reserve-native-simd.wasm"

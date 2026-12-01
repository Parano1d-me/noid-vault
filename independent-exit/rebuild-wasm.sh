#!/usr/bin/env bash
# Independent Linux rebuild; compares pinned binaries and never replaces them.
set -euo pipefail
# Rust panic locations retain absolute dependency paths in the original binaries.
# Use the original Cargo path only on a disposable builder; do not change a host's
# existing Cargo installation or attempt to hide a mismatch with binary rewriting.
if [[ "${CARGO_HOME:-}" != /root/NOID/tools/cargo ]]; then
  printf '%s\n' 'Use a disposable Linux builder with CARGO_HOME=/root/NOID/tools/cargo.' >&2
  exit 1
fi
here=$(cd "$(dirname "$0")" && pwd)
repo=$(dirname "$here")
work=$(mktemp -d "${TMPDIR:-/tmp}/noid-wasm-rebuild-XXXXXX")
out="$here/build/wasm-rebuild"
mkdir -p "$out"
rust=1.96.0
prover_commit=11b17282d2d7acd84ad5e5538a1c9a41c7d8d95c
native_commit=139921c901055a70b61831c3fcde4c440599cfb6

# These source IDs are recovered from the original build checkout and recipe.
git init --quiet "$work/prover-source"
git -C "$work/prover-source" remote add origin https://git.parano1d.org/ignotusnemo/parano1dx.git
git -C "$work/prover-source" fetch --quiet --depth=1 origin "$prover_commit"
git -C "$work/prover-source" checkout --quiet --detach FETCH_HEAD
test "$(git -C "$work/prover-source" rev-parse HEAD)" = "$prover_commit"
git init --quiet "$work/native-source"
git -C "$work/native-source" remote add origin https://github.com/noidwallet/noid-wallet.git
git -C "$work/native-source" fetch --quiet --depth=1 origin "$native_commit"
git -C "$work/native-source" checkout --quiet --detach FETCH_HEAD
test "$(git -C "$work/native-source" rev-parse HEAD)" = "$native_commit"

# Do not inherit local overrides or flags that could silently change the compiler.
unset RUSTFLAGS CARGO_ENCODED_RUSTFLAGS RUSTC_WRAPPER RUSTC_WORKSPACE_WRAPPER
rustup run "$rust" rustc --version --verbose > "$out/rustc.txt"
grep -q '^release: 1.96.0$' "$out/rustc.txt"
export CARGO_TARGET_DIR="$work/prover-target"
rustup run "$rust" cargo build --manifest-path "$work/prover-source/experiments/native-vault/Cargo.toml" \
  --locked --release --target wasm32-wasip1 -p parano1dx-vault-prover --bin parano1dx-vault-prover
cp "$CARGO_TARGET_DIR/wasm32-wasip1/release/parano1dx-vault-prover.wasm" "$out/prover.wasm"

mkdir -p "$work/native-source/core/examples"
cp "$repo/multichain/phone/reserve_native.rs" "$repo/multichain/phone/reserve_verify.rs" "$repo/multichain/phone/reserve_tx_tree.rs" "$work/native-source/core/examples/"
export CARGO_TARGET_DIR="$work/native-target" RUSTFLAGS='-C target-feature=+simd128'
rustup run "$rust" cargo build --manifest-path "$work/native-source/core/Cargo.toml" \
  --locked --release --target wasm32-wasip1 --example reserve_native
cp "$CARGO_TARGET_DIR/wasm32-wasip1/release/examples/reserve_native.wasm" "$out/reserve-native-simd.wasm"

# Protocol tests emit a public synthetic unsigned intent fixture for WASI tests.
CARGO_TARGET_DIR="$work/native-host-target" RUSTFLAGS='' NATIVE_INCLUSION_FIXTURE="$out/native-inclusion-fixture.json" \
  rustup run "$rust" cargo test --manifest-path "$work/native-source/core/Cargo.toml" \
  --locked --release --example reserve_native > "$out/native-inclusion-tests.txt" 2>&1
cat "$out/native-inclusion-tests.txt"


sha256sum "$out/prover.wasm" "$out/reserve-native-simd.wasm" > "$out/rebuilt-sha256.txt"
{
  printf 'Prover source: %s\nNative source: %s\n' "$prover_commit" "$native_commit"
  printf 'Target: wasm32-wasip1\nCompiler: Rust %s\nCargo home: %s\nNative RUSTFLAGS: -C target-feature=+simd128\n' "$rust" "$CARGO_HOME"
  sha256sum "$repo/multichain/phone/reserve_native.rs" "$repo/multichain/phone/reserve_verify.rs" "$repo/multichain/phone/reserve_tx_tree.rs"
} > "$out/inputs.txt"
cmp "$out/prover.wasm" "$here/prover.wasm"
cmp "$out/reserve-native-simd.wasm" "$repo/multichain/phone/reserve-native-simd.wasm"
printf 'Both source rebuilds match the pinned shipped WASM bytes.\n' > "$out/result.txt"
cat "$out/result.txt"

# Solana vault program: source and provenance

Copied read-only from contabo2 `/root/NOID/reserve-multichain/streaming-mainnet/` on 17 Nov 2026, before that server is shut down. It was in no repo before (review finding ARC-02).

- `source/`: Rust workspace (`solana/` is the program; `auth/`, `prover/`, `vendor/` its NOID proof verifier and Plonky3 parts). `source/results/` (50 MB of test vectors) was left on the server.
- `results/parano1dx_vault_solana.so`: the built program, sha256 `ed6714a71eb83971afcc2ae5a99821b70e47f0189840ea6e1b39511566d66516`, 283,432 bytes. `results/build.log`: the build output.
- `build.sh`: the build command used (cargo-build-sbf 4.6.0, platform-tools v1.58, `--features wide-transport`, `--locked`). Server toolchain: cargo/rustc 1.96.0.
- `deploy.py`: how it was deployed (key file paths and public addresses only, no secrets).

**On-chain check (17 Nov 2026, api.mainnet-beta.solana.com):** program `EWnbjnvWkmmgRTG3ShVfEjPoGXDL67S5Ay6jN654uvFP`, program data `5nM4TkJenPDCbXzef4muHXr1J6zES164rWGWx2Nz1N54`: bytes after the 45-byte header equal this `.so` exactly (283,432 bytes, rest zero). Upgrade authority is `null`: the program can never change.

**Not yet shown:** that `source/` rebuilds to exactly this `.so`. That needs the same toolchain (above) and is a job for the specialist review. `program.json` names `DZXnDzgM...`, which is the devnet program from the same folder, not mainnet.

Not copied on purpose: `loader/` (deployment journal, private), `live-*` (test funding files), `target/` (build cache), `backup/`.

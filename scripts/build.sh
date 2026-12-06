#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

target=wasm32-unknown-unknown
libdir=$(rustc --print target-libdir --target "$target")
export CARGO_TARGET_DIR="$PWD/target"
if [[ -d "$libdir" ]]; then
    cargo build --release --target "$target" --locked --offline
else
    docker run --rm --volume "$PWD:/work" --workdir /work --env CARGO_TARGET_DIR=/work/target \
        rust:1.100.1-bookworm bash -ec 'rustup target add wasm32-unknown-unknown && cargo build --release --target wasm32-unknown-unknown --locked --offline'
fi

bun --no-env-file build index.ts --target=bun --format=esm --outfile=dist/server.js \
    --external @opencode/plugin --external @opencode/plugin/rpc
bun run build:gui
cp "target/$target/release/opencode_roles.wasm" dist/roles.wasm

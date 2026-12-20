#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

target=wasm32-unknown-unknown
mkdir -p dist
bun --no-env-file build src/index.ts --target=bun --format=esm --outfile=dist/server.mjs --external @opencode/plugin/rpc
rm -f dist/roles.wasm
cargo build --release --target "$target" --locked --offline
cp "target/$target/release/opencode_roles.wasm" dist/roles.wasm

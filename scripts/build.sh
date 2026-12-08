#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

target=wasm32-unknown-unknown
bun --no-env-file build index.ts --target=bun --format=esm --outfile=dist/server.mjs --external @opencode/plugin/rpc
if cargo build --release --target "$target" --locked --offline 2>/dev/null; then
	cp "target/$target/release/opencode_roles.wasm" dist/roles.wasm
else
	test -f dist/roles.wasm
	printf '%s\n' 'wasm target unavailable; using the existing dist/roles.wasm' >&2
fi

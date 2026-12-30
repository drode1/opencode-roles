#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

mkdir -p dist
bun --no-env-file build src/index.ts --target=bun --format=esm --outfile=dist/server.mjs --external @opencode/plugin/rpc

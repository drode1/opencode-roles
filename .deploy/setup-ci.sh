#!/usr/bin/env bash
set -euo pipefail

if [[ -f rust-toolchain.toml ]]; then
  channel=$(python3 -c 'import sys, tomllib; print(tomllib.load(open(sys.argv[1], "rb"))["toolchain"]["channel"])' rust-toolchain.toml)
  test "$channel" = "$RUSTUP_TOOLCHAIN"
  test "$(rustc --version | cut -d ' ' -f2)" = "$channel"
  rustup target list --installed | grep -Fx wasm32-unknown-unknown
fi

if [[ -f package-lock.json ]]; then
  npm ci
fi

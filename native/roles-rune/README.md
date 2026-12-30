# Roles Rune native prototype

This directory is the first native Rust/Rune implementation of the Roles settings surface.
It is intentionally separate from `plugins/roles/`: the current OpenCode plugin loader accepts
the PsychoScript entrypoint from `plugin.toml`, while a native Rust screen must be hosted as a
Rune application or wired into an OpenCode Rune Lane B feature.

Run locally with:

```sh
cargo run --manifest-path native/roles-rune/Cargo.toml
```

The UI is built from Rust `rune`/`rune-kit` elements. The model list, role rows and effort control
are native state; there is no browser DOM, JavaScript or CSS in this prototype.

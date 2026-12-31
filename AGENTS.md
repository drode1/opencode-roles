# AGENTS.md

## Plugin structure

- The OpenCode Desktop plugin directory is `plugins/roles/`. `plugin.toml` sets its ID, version, contract, and stores. The version must match `package.json`.
- `init.tsx` registers the window commands and the panel. `settings-panel.tsx` edits the saved configuration, `role-settings.ts` requests the roles from the server.
- Screens are written in TSX for Psychoscript. OpenCode Desktop strips the types and parses JSX itself, so there is no build, and the tag holds the sources. Do not use `enum`, `namespace`, constructor parameter properties, or `#private`.
- The server in `src/` is built with Bun into `dist/server.mjs`, and the Rust runtime into the packaged `dist/sidecar/<platform>-<arch>/opencode-roles-sidecar`. Preserve the contract of the options, roles, and fallback.
- `src/sidecar.ts` is a thin host adapter: it starts the Rust sidecar over line-oriented `v1` stdio RPC. Model selection, error classification, and the cooldown policy must stay in Rust.
- Do not change the look and behavior of the screen in `plugins/roles/` without agreement and a local UI check.

## OpenCode contract

- Check API calls against the contract from `plugin.toml` and the official declarations from `@opencode/plugin` in `devDependencies`: when you raise `contract`, raise the package version too. `npm run typecheck` checks the screens in strict mode with `plugins/tsconfig.json`.
- The window UI uses only `@opencode/plugin` and JSX with `ui` nodes. Get services through the window context. Rendering returns nodes synchronously; after asynchronous actions finish, update the view.
- Settings are edited in `settings-panel.tsx`. The saved OpenCode values take precedence over the original parameters of the local OpenCode.

## Repositories and releases

- The primary repository is Forgejo `e.remezov/opencode-roles`: push commits, branches, and tags there. After `main` is checked, the `release` job in `.forgejo/workflows/ci.yml` bumps the patch version, creates the tag, and creates the release. Mark a commit without a release with `[skip ci]`.
- GitHub `drode1/opencode-roles` is a mirror. Forgejo pushes branches and tags to it over SSH, and `.github/workflows/github-release.yml` publishes the release by tag. Do not push to GitHub directly: the mirror overwrites the changes.

## Localization

- Use `I18n.T` and the catalogs `plugins/roles/locales/ru.json` and `en.json`.
- When you change messages, keep the same keys, substitution parameters, and plural forms. Do not translate command, RPC, and model identifiers.

## Checks and delivery

- `npm run check` is the single local and CI check. Tests must call the plugin implementation and check observable behavior.
- `scripts/build.sh` checks the manifest and, in `--typecheck` mode, checks the screens against the `@opencode/plugin` declarations. The tests load the screens through `test/gui-module.mjs`. `scripts/build-server.sh` builds the server from the same tag.
- The deliverable is the release tag `vX.Y.Z` (the source directory `plugins/roles` in it). OpenCode installs the plugin from a Git package over `git+ssh` with an exact tag; do not copy the directory by hand, do not use `opencode-desktop --plugin-dir`, and do not delete plugin directories. Rollback is a tag change in the same `package` entry in `opencode.json`.
- The build script is named `bundle`. Do not add `build`, `prepare`, `prepack`, `install`, `preinstall` or `postinstall` to the `package.json` scripts: on an install from Git, npm then runs a nested `npm install`, and OpenCode does not run it and does not load the plugin.

## Sidecar in the tag

OpenCode installs a Git plugin without building it, so the tag must hold `dist/sidecar/darwin-arm64` and `dist/sidecar/linux-x64`. After any change in `src/*.rs` or `Cargo.*`, run `node .deploy/tag-sidecars.mjs build` on a Mac and commit the staged files. The release stops at `node .deploy/tag-sidecars.mjs check` when a sidecar is missing or older than the Rust sources.

## Versions and releases

- Versions follow [SemVer 2.0.0](https://semver.org/): `MAJOR.MINOR.PATCH`, tag `vX.Y.Z`. The public contract: the server options in `opencode.json`, the package `exports`, the permissions and stores from `plugin.toml`, the `opencode-roles-config` helper, and the behavior of roles and fallback.
- `PATCH` - bug fixes and backward-compatible corrections.
- `MINOR` - backward-compatible features and additions.
- `MAJOR` - incompatible changes and migrations, a full redesign, and large features that the operator assigned to `MAJOR`.
- Documentation-only changes and internal test-only changes do not change the version. Mark their commit to `main` with `[skip ci]`; otherwise CI releases a `PATCH`.
- Before every release, determine the bump and record it with the reason in `CHANGELOG.md`. State the same bump and reason in the release notes. Forgejo CI creates the release with a generic description, so add them after publication.
- On a push to `main`, Forgejo CI bumps `PATCH` itself if the tag of the current version already points to another commit, updates the manifests, and publishes the release. A commit with `[skip ci]` does not start a release. Do not change the version by hand for `PATCH`.
- For `MINOR` and `MAJOR`, bump the version in the same branch: `npm run version:bump -- X.Y.Z`, with the lower numbers reset to zero. The command updates `.version-bump.json`, `package.json`, `package-lock.json` and `plugins/roles/plugin.toml`. Describe the upgrade steps for incompatible changes in `CHANGELOG.md`.
- The versions in the manifests, the package, the tag, and the release must match: check with `npm run version:check`.
- Do not move or overwrite a published tag: a fix goes out as a new version.

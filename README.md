# Roles for OpenCode Dev

<p align="center">
  <a href="README.md">English</a> |
  <a href="README_RU.md">Русский</a>
</p>

> **Disclaimer.** This is an independent plugin. It is not affiliated with, endorsed by or maintained by the OpenCode project or Anomaly.

A Rune Desktop plugin with a roles editor. Open it with `/roles` or **Settings → Roles**. Each card holds a model chain and the agent bindings. Fleet uses the same roles to assign workers. The OpenCode server plugin is maintained separately in [opencode-roles-server](https://github.com/drode1/opencode-roles-server).

## Install

The plugin ships as the source directory `plugins/roles` in an immutable release tag `vX.Y.Z`. Download `roles-rune-plugin-vX.Y.Z.zip` from [Releases](https://github.com/drode1/opencode-roles/releases), or clone the exact version:

```sh
git clone --branch vX.Y.Z --depth 1 https://github.com/drode1/opencode-roles.git opencode-roles-vX.Y.Z
```

Close Rune, keep your current `<data>/plugins/roles` for rollback and replace it with `plugins/roles` from the release. On macOS `<data>` is `~/Library/Application Support/rune-opencode`. On first start allow the plugin in **Settings → Extensions → Plugins** if Rune shows `Waiting for your OK`.

To try it without installing, from the repository root:

```sh
opencode-desktop --plugin-dir "$PWD/plugins/roles"
```

This checks loading from the given directory but not the regular trust of an installed plugin.

Install the helper from the same tag into a directory on the app's `PATH`:

```sh
install -m 700 scripts/server_roles.py "$HOME/.local/bin/opencode-roles-config"
```

Grant the `process` permission (to run the helper) and `server-write` (to talk to Roles Server).

## Settings

- Global settings need a local Roles Server. The helper checks the revision of `~/.config/opencode/opencode.json`, keeps the previous version next to it in `.roles-server-backup` and updates `roles`, `agentRoles` and `fleetRoleLinks`. Desktop storage keeps no separate copy.
- Drag models by the equals sign to change the fallback order. Choosing another role instead of models replaces the whole chain. Cyclic links are not allowed.
- After saving, the editor compares the chains with Roles Server. If the server has not applied the settings yet, reload the roles before editing again.
- `/role` sets or clears the role of the current chat on its server.

## Checks

Needs Node.js 24+, Python 3.11+, Bash and curl. TypeScript and Deno tools are installed from the lockfile:

```sh
npm ci
npm run check
```

`check` runs lint, typecheck, a build check of the sources, behaviour tests and the version check. `bundle` does not compile the plugin: it checks the manifest and CommonJS syntax.

## License

MIT, see [LICENSE](LICENSE).

## Screenshots

![Roles editor showing model chains and agent bindings for developer and reviewer with sample data](docs/screenshots/roles.png)

# Roles for OpenCode

<p align="center">
  <a href="README.md">English</a> |
  <a href="README_RU.md">Русский</a>
</p>

> **Disclaimer.** This is an independent plugin. It is not affiliated with, endorsed by or maintained by the OpenCode project or Anomaly.

An OpenCode plugin with server roles and a roles editor for OpenCode Desktop. Open it with `/roles` or **Settings → Roles**. Each card holds a model chain and the agent bindings. Fleet uses the same roles to assign workers.

## Requirements

- **Editor:** OpenCode Desktop 2.6.7 or newer (GUI contract 1.23) and the `opencode-roles-config` helper, which runs on the system `/usr/bin/python3`.
- **Roles on the server:** OpenCode 2.x on macOS with Apple silicon or on Linux x64. The release tag holds the Rust sidecar for these two platforms.
- **Development:** see [Checks](#checks).

## Server

The server part can:

- pick a role with `/role <name>`;
- apply `agentRoles` to named agents automatically;
- derive agent role bindings from Markdown frontmatter (`model: "@role"` or `role: "@role"`) in `.agents/` and OpenCode agent directories, with explicit `agentRoles` taking priority;
- run one message on a role for a single turn: `@fixer fix the test`;
- restore the previous model after the answer;
- walk a fallback chain when a provider fails.

A chain item is written as `provider/model:effort`. A provider model whose id itself starts with `@` (for example the OMP role `omp/@slow` from `opencode-omp-acp`) is allowed too, also with effort: `omp/@slow:high`. Ids like `provider/model@tag` without `#` are still rejected.

### Runtime architecture

The package keeps the OpenCode plugin contract in a small JavaScript adapter and runs model selection, fallback classification and cooldown calculation in the packaged Rust sidecar. The adapter starts `dist/sidecar/<platform>-<arch>/opencode-roles-sidecar` over the line-oriented `v1` stdio RPC. One process serves every open folder and stops with the plugin. If it fails, OpenCode keeps its own retry decision. Set `OPENCODE_ROLES_SIDECAR` only for local development or diagnostics. The Desktop editor in `plugins/roles` is written in TSX for Psychoscript, OpenCode Desktop's JavaScript engine: the app reads the sources as they are, so nothing is built.

### Markdown agent role aliases

Roles reads top-level Markdown agent files from these locations:

- project `.agents/`, `.agents/agents/`, and `.opencode/agents/`;
- global `$XDG_CONFIG_HOME/.agents/`, `$XDG_CONFIG_HOME/.agents/agents/`, and `$XDG_CONFIG_HOME/opencode/agents/` (with `~/.config` as the default for `XDG_CONFIG_HOME`);
- `~/.agents/` and `~/.agents/agents/`.

An agent can bind itself to a configured role with either frontmatter form:

```md
---
name: reviewer
model: "@review"
---
```

```md
---
name: fixer
role: "@implement"
---
```

An agent file without `name` binds the agent named after the file, as in OpenCode. Agents in nested folders are not read: bind them in `agentRoles`. Project files override global files with the same agent name. An explicit `agentRoles` entry overrides a Markdown alias. When the primary model of the resolved role is unavailable, Roles selects the next available model from that role's chain.

Keep only built-in OpenCode agents, such as `build`, `plan`, `explore` and `summary`, in `agentRoles`: they have no Markdown file. Set the roles of your own agents in their files. A duplicate entry in `agentRoles` overrides the file, so later edits to the role in the file have no effect.

Replace the old `opencode-roles-server` entry in `opencode.json`, keep its `options` and update the helper from the same tag.

Put an exact tag into `plugins` in `opencode.json` using SSH:

```json
"git+ssh://git@github.com/drode1/opencode-roles.git#vX.Y.Z"
```

## OpenCode Desktop

The package exports both `./server` and `./gui-experimental`. Install and update the plugin from the versioned `git+ssh://` package entry in `opencode.json`; the same entry loads the Desktop editor. Skip manual panel installation if the editor is already loaded from Git.

Restart OpenCode after changing the versioned ref. On first start allow the plugin in **Settings → Extensions → Plugins** if OpenCode shows `Waiting for your OK`.

Do not clone or copy plugin files manually, do not install with `opencode-desktop --plugin-dir`, and do not remove plugin directories to upgrade.

Install the helper from the same tag into a directory on the app's `PATH`:

```sh
install -m 700 scripts/server_roles.py "$HOME/.local/bin/opencode-roles-config"
```

Grant the `process` permission (to run the helper) and `server-write` (to talk to Roles Server).

## Rollback

To roll back, change the versioned tag in the same `git+ssh://` plugin entry in `opencode.json` to a previously published tag, then restart OpenCode:

```json
"git+ssh://git@github.com/drode1/opencode-roles.git#v1.0.11"
```

Rollback uses the same Git package and versioned ref, so there is no manual cloning, no `opencode-desktop --plugin-dir`, and no `rm -rf` plugin deletion. To list published tags without cloning the repository:

```sh
git ls-remote --tags git@github.com:drode1/opencode-roles.git 'refs/tags/v*'
```

## Settings

- Global settings need a local Roles Server. The helper checks the revision of `~/.config/opencode/opencode.json`, keeps the previous version next to it in `.roles-server-backup` and updates `roles`, `agentRoles` and `fleetRoleLinks`. Desktop storage keeps no separate copy.
- Drag a role, a model or an agent by the `=` handle on its left to reorder it. The order of the models is the fallback order, and the effort of each model is picked in the list on its right. Choosing another role instead of models replaces the whole chain. Cyclic links are not allowed.
- After saving, the editor compares the chains with Roles Server. If the server has not applied the settings yet, reload the roles before editing again.
- `/role` sets or clears the role of the current chat on its server.

An edited chain reaches the sessions that already use the role, and never in the middle of a turn. Idle Fleet sessions take it at once, because their mail starts turns without a user prompt; the ones idle for over a week take it after their next turn. Busy sessions take it when the turn ends, other chats with their next prompt. A model you chose in a chat stays, unless it is the first model of the role: such a chat follows the role. Select the role again to drop your choice. A session of a removed role keeps its model until the role returns. Sessions bound by a version without this follow the role only if they work, or began, on its first model. Assigning another role to an agent of Fleet in `fleet.toml` is not an edit of a role: a running agent needs that role selected once.

An explicit model selection in a parent session keeps the chosen model while it works and does not disable fallback. On a limit Roles switches to the next available model of the role, or to the first available model of the role when the chosen model is not in its chain. `/role off` still disables fallback, `/role <name>` binds a role and `@role task` works for one turn. Child sessions keep their `agentRoles` behavior.

With fallback enabled, Roles handles HTTP 429 and quota errors before OpenCode retries the request. In both parent and child sessions, Roles switches to the next available model in the role and requests an immediate retry. If no replacement is available, OpenCode keeps its original retry decision. When `opencode-subscription-fallback` is installed, it gets to switch accounts first; Roles changes the model only if no other account is available. For a bound role, Roles remembers the last model’s cooldown even when the chain is exhausted. A failure older than the current step or explicitly attributed to a different model cannot advance the chain or end a one-shot role.

### Account fallback integration

`opencode-subscription-fallback` owns subscription rotation for Codex, OpenCode Go and configured `provider:<integration>` groups. Roles owns model-chain fallback. Install both plugins when you want an account retry before moving to another model. The subscription plugin exposes the external account rotator through the shared account-rotation contract, so Roles preserves that order and waits for its result.

Subscription order is stored by OpenCode's stable `connection.id`. Labels and email addresses are display data; the OpenCode page shows them together with the ID. An older order written with labels is migrated only when every label has one clear connection, then saved back in ID form. Duplicate labels require a manual selection in Subscription Fallback.

The cooldown accounts for `Retry-After` and `retryAfterMs`. With `fallbackRevertPolicy: "cooldown-expiry"`, the next user prompt restores the original model if it is available, its cooldown is over and at least `fallbackRevertDelayMs` has passed since the failure that moved the session away from it. The delay defaults to `300000` (5 minutes); `0` leaves only the cooldown. Set it in the plugin options in `opencode.json`, or through `revertDelayMs` of the `setFallback` method of the `roles.settings` RPC. The delay does not hold back switching to the next backup model or selecting a role or model explicitly. If a model fails and no backup is left, Roles returns to the original model as soon as its cooldown is over. The return is also checked at the end of every successful turn, because Fleet mail, goals and finished shells start turns with a synthetic message and not with a user prompt. Such a message never selects a role, and an `@role` in it stays plain text. While the original model is away, a session also moves up to the best free model between the original and the current one, after the same delay. A role selected while its first model is missing from the catalog returns to that model the same way. With `"never"`, Roles stays on the fallback model. Authentication errors, access denials and invalid requests do not trigger a switch.

## Checks

Needs Node.js 24+, Python 3.11+, Bash and curl. TypeScript and Deno tools are installed from the lockfile:

```sh
npm ci
npm run check
```

`npm run check` validates the editor, server and Rust sidecar. `npm run bundle` writes `dist/server.mjs` and the platform-specific sidecar under `dist/sidecar/` using Bun and the pinned Rust toolchain. The package must include the sidecar for every platform it supports.

## License

MIT, see [LICENSE](LICENSE).

## Screenshots

![Roles editor with developer, reviewer, and fixer model chains on sample data](docs/screenshots/roles.png)

![Desktop session notice after /role fixer switches to demo/code with the high variant](docs/screenshots/role-fixer.png)

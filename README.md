# OpenCode Roles Server

> **Disclaimer.** This is an independent plugin. It is not affiliated with, endorsed by or maintained by the OpenCode project or Anomaly.
>
> **Дисклеймер.** Это независимый плагин. Он не связан с проектом OpenCode и компанией Anomaly, не одобрен и не поддерживается ими.

[English](#english) · [Русский](#русский)

## English

A server-side roles plugin for OpenCode, used by Rune. It can:

- pick a role with `/role <name>`;
- apply `agentRoles` to named agents automatically;
- run one message on a role for a single turn: `@fixer fix the test`;
- restore the previous model after the answer;
- walk a fallback chain when a provider fails.

A chain item is written as `provider/model:effort`. A provider model whose id itself starts with `@` (for example the OMP role `omp/@slow` from `opencode-omp-acp`) is allowed too, also with effort: `omp/@slow:high`. Ids like `provider/model@tag` without `#` are still rejected.

The roles editor UI for Rune lives in the separate [opencode-roles](https://github.com/drode1/opencode-roles) repository.

### Install

Put an exact tag into `plugins` in `opencode.json`:

```json
"git+https://github.com/drode1/opencode-roles-server.git#vX.Y.Z"
```

Before updating, compare the published tag with its source commit:

```sh
git ls-remote https://github.com/drode1/opencode-roles-server.git 'refs/tags/vX.Y.Z' 'refs/tags/vX.Y.Z^{}'
git fetch --no-tags https://github.com/drode1/opencode-roles-server.git vX.Y.Z
git show -s --format='%H %P' FETCH_HEAD
```

For an annotated tag the `^{}` entry is the release commit; its parent is the checked source commit. Do not install from the `opencode-dist` branch. The package needs `@opencode/plugin/rpc` from the OpenCode runtime; it is not a dependency.

### Build and checks

Needs Node.js, Bun and the Rust toolchain pinned in `rust-toolchain.toml`.

```sh
npm ci
npm run check
```

### License

MIT, see [LICENSE](LICENSE).

## Русский

Серверный плагин ролей для OpenCode, который использует Rune. Умеет:

- выбирать роль командой `/role <name>`;
- автоматически применять `agentRoles` к именованным агентам;
- выполнять сообщение на роли один ход: `@fixer исправь тест`;
- возвращать прежнюю модель после ответа;
- переключаться по резервной цепочке при ошибке провайдера.

Элемент цепочки роли записывается как `provider/model:effort`. Модель провайдера, чей id сам начинается с `@` (например, роль OMP `omp/@slow` из плагина `opencode-omp-acp`), тоже допустима, в том числе с effort: `omp/@slow:high`. Id вида `provider/model@tag` без `#` по-прежнему не принимается.

Редактор ролей для Rune находится в отдельном репозитории [opencode-roles](https://github.com/drode1/opencode-roles).

### Установка

Указывайте в `plugins` файла `opencode.json` точный тег:

```json
"git+https://github.com/drode1/opencode-roles-server.git#vX.Y.Z"
```

Перед обновлением сверьте опубликованный тег и исходный SHA:

```sh
git ls-remote https://github.com/drode1/opencode-roles-server.git 'refs/tags/vX.Y.Z' 'refs/tags/vX.Y.Z^{}'
git fetch --no-tags https://github.com/drode1/opencode-roles-server.git vX.Y.Z
git show -s --format='%H %P' FETCH_HEAD
```

Для аннотированного тега запись `^{}` — SHA релизного коммита, а его родитель — проверенный исходный коммит. Не используйте ветку `opencode-dist`. Пакету нужен `@opencode/plugin/rpc` из runtime OpenCode; он не входит в зависимости.

### Сборка и проверки

Нужны Node.js, Bun и toolchain Rust, закреплённый в `rust-toolchain.toml`.

```sh
npm ci
npm run check
```

### Лицензия

MIT, см. [LICENSE](LICENSE).

## Screenshots / Скриншоты

![Вывод терминала после /role fixer: роль fixer, модель demo/code#high](docs/screenshots/role-fixer.png)

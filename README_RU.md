# OpenCode Roles Server

<p align="center">
  <a href="README.md">English</a> |
  <a href="README_RU.md">Русский</a>
</p>

> **Дисклеймер.** Это независимый плагин. Он не связан с проектом OpenCode и компанией Anomaly, не одобрен и не поддерживается ими.

Серверный плагин ролей для OpenCode, который использует Rune. Умеет:

- выбирать роль командой `/role <name>`;
- автоматически применять `agentRoles` к именованным агентам;
- выполнять сообщение на роли один ход: `@fixer исправь тест`;
- возвращать прежнюю модель после ответа;
- переключаться по резервной цепочке при ошибке провайдера.

Элемент цепочки роли записывается как `provider/model:effort`. Модель провайдера, чей id сам начинается с `@` (например, роль OMP `omp/@slow` из плагина `opencode-omp-acp`), тоже допустима, в том числе с effort: `omp/@slow:high`. Id вида `provider/model@tag` без `#` по-прежнему не принимается.

Редактор ролей для Rune находится в отдельном репозитории [opencode-roles](https://github.com/drode1/opencode-roles).

## Установка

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

## Сборка и проверки

Нужны Node.js, Bun и toolchain Rust, закреплённый в `rust-toolchain.toml`.

```sh
npm ci
npm run check
```

## Лицензия

MIT, см. [LICENSE](LICENSE).

## Скриншоты

![Вывод терминала после /role fixer: роль fixer, модель demo/code#high](docs/screenshots/role-fixer.png)

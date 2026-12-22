# Roles для OpenCode Dev

<p align="center">
  <a href="README.md">English</a> |
  <a href="README_RU.md">Русский</a>
</p>

> **Дисклеймер.** Это независимый плагин. Он не связан с проектом OpenCode и компанией Anomaly, не одобрен и не поддерживается ими.

Плагин Rune Desktop с редактором ролей. Откройте его через `/roles` или **Settings → Roles**. В каждой карточке собраны цепочка моделей и привязки агентов. Fleet использует те же роли для назначения исполнителей.

## Сервер

Серверный плагин ролей для OpenCode, который использует Rune. Умеет:

- выбирать роль командой `/role <name>`;
- автоматически применять `agentRoles` к именованным агентам;
- выполнять сообщение на роли один ход: `@fixer исправь тест`;
- возвращать прежнюю модель после ответа;
- переключаться по резервной цепочке при ошибке провайдера.

Элемент цепочки роли записывается как `provider/model:effort`. Модель провайдера, чей id сам начинается с `@` (например, роль OMP `omp/@slow` из плагина `opencode-omp-acp`), тоже допустима, в том числе с effort: `omp/@slow:high`. Id вида `provider/model@tag` без `#` по-прежнему не принимается.

Замените старую запись `opencode-roles-server` в `opencode.json`, сохраните `options` и обновите утилиту из того же тега.

Указывайте в `plugins` файла `opencode.json` точный тег:

```json
"git+https://github.com/drode1/opencode-roles.git#vX.Y.Z"
```

## Rune Desktop

Сервер `./server` и редактор `./gui-experimental` входят в один пакет. Если редактор уже загружен из Git, пропустите ручную установку панели.

Плагин поставляется исходным каталогом `plugins/roles` в неизменяемом release tag `vX.Y.Z`. Скачайте `roles-rune-plugin-vX.Y.Z.zip` из [Releases](https://github.com/drode1/opencode-roles/releases) или получите точную версию:

```sh
git clone --branch vX.Y.Z --depth 1 https://github.com/drode1/opencode-roles.git opencode-roles-vX.Y.Z
```

Закройте Rune, сохраните текущий каталог `<data>/plugins/roles` для отката и замените его каталогом `plugins/roles` из выпуска. На macOS `<data>` — `~/Library/Application Support/rune-opencode`. При первом запуске разрешите плагин в **Settings → Extensions → Plugins**, если Rune показывает `Waiting for your OK`.

Для проверки без установки запустите из корня репозитория:

```sh
opencode-desktop --plugin-dir "$PWD/plugins/roles"
```

Это проверяет загрузку из указанного каталога, но не подтверждает штатный trust установленного плагина.

Установите утилиту из того же тега в каталог из PATH приложения:

```sh
install -m 700 scripts/server_roles.py "$HOME/.local/bin/opencode-roles-config"
```

Подтвердите разрешения `process` для запуска утилиты и `server-write` для обращения к Roles Server.

## Настройки

- Для глобальных настроек нужен локальный Roles Server. Утилита проверяет ревизию `~/.config/opencode/opencode.json`, сохраняет предыдущую версию рядом в `.roles-server-backup` и обновляет `roles`, `agentRoles` и связи `fleetRoleLinks`. Отдельной копии настроек в хранилище Desktop нет.
- Перетащите модели за знак равенства, чтобы изменить порядок fallback. Выбор другой роли вместо моделей заменяет всю цепочку. Циклические связи запрещены.
- После сохранения редактор сверяет цепочки с Roles Server. Если сервер ещё не применил настройки, перечитайте роли перед повторной правкой.
- Команда `/role` меняет или снимает роль текущего чата на его сервере.

При включённом fallback Roles реагирует на HTTP 429 и исчерпание квоты ещё до повтора запроса OpenCode. В том числе в дочерней сессии плагин выбирает следующую доступную модель роли и сразу повторяет запрос на ней. Если замены нет, сохраняется штатное решение OpenCode о повторе. Для привязанной роли плагин запоминает срок блокировки последней модели даже при исчерпании цепочки. Ошибка, возникшая до начала текущего шага или явно относящаяся к другой модели, не переключает модель и не завершает разовую роль.

Срок блокировки модели учитывает `Retry-After` и `retryAfterMs`. При `fallbackRevertPolicy: "cooldown-expiry"` следующий запрос пользователя после снятия блокировки возвращает исходную модель, если она доступна. При `"never"` автоматического возврата нет. Ошибки авторизации, доступа и некорректные запросы не вызывают переключения.

## Проверки

Нужны Node.js 24+, Python 3.11+, Bash и curl. Инструменты TypeScript и Deno устанавливаются из lockfile:

```sh
npm ci
npm run check
```

`npm run check` проверяет Rune и сервер. Для сборки `dist/server.mjs` и `dist/roles.wasm` нужны Bun и Rust из `rust-toolchain.toml` с целью `wasm32-unknown-unknown`.

## Лицензия

MIT, см. [LICENSE](LICENSE).

## Скриншоты

![Редактор Roles: цепочки моделей и привязки агентов для ролей developer и reviewer на тестовых данных](docs/screenshots/roles.png)

![Вывод терминала после /role fixer: роль fixer, модель demo/code#high](docs/screenshots/role-fixer.png)

# Roles для OpenCode Dev

Откройте редактор через `/roles` или **Settings → Roles**. В каждой карточке собраны цепочка моделей и привязки агентов. Fleet использует те же роли для назначения исполнителей.

![Редактор Roles: цепочки моделей и привязки агентов для ролей developer и reviewer на тестовых данных](docs/screenshots/roles.png)

## Установка

Плагин поставляется исходным каталогом `plugins/roles` в неизменяемом release tag `vX.Y.Z`. Получите точную версию:

```sh
git clone --branch vX.Y.Z --depth 1 https://github.com/drode1/opencode-roles.git opencode-roles-vX.Y.Z
```

Закройте Rune, сохраните текущий каталог `<data>/plugins/roles` для отката и замените его каталогом `plugins/roles` из клона. На macOS `<data>` - `~/Library/Application Support/rune-opencode`. При первом запуске разрешите плагин в **Settings → Extensions → Plugins**, если Rune показывает `Waiting for your OK`.

Для проверки без установки запустите из корня репозитория:

```sh
opencode-desktop --plugin-dir "$PWD/plugins/roles"
```

Это проверяет загрузку из указанного каталога, но не подтверждает штатный trust установленного плагина. Серверный плагин OpenCode поддерживается отдельно в `opencode-roles-server`.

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

## Проверки и выпуск

Нужны Node.js 24+, Python 3.11+, Bash и curl. Инструменты TypeScript и Deno устанавливаются из lockfile:

```sh
npm ci
npm run check
```

`check` объединяет lint, проверку типов, сборочную проверку исходников, поведенческие тесты и проверку версий. `bundle` не компилирует плагин: он проверяет манифест и синтаксис CommonJS. Typecheck загружает официальные декларации закреплённой ревизии во временный каталог. Forgejo выпускает `vX.Y.Z` из `main`; тег содержит рабочий каталог `plugins/roles`. Отдельная ветка `opencode-dist` не используется.


# AGENTS.md

## Структура плагина

- Каталог OpenCode Desktop-плагина - `plugins/roles/`. `plugin.toml` задаёт его ID, версию, контракт и stores. Версия должна совпадать с `package.json`.
- `init.js` регистрирует оконные команды и панель. `settings-panel.js` редактирует сохранённую конфигурацию, `role-settings.js` проверяет её и разрешает связанные роли.
- Сервер в `src/` собирается через Bun в `dist/server.mjs`, а Rust runtime — в packaged `dist/sidecar/<platform>-<arch>/opencode-roles-sidecar`. Сохраняй контракт options, роли и fallback.
- `src/sidecar.ts` — тонкий host adapter: он запускает Rust sidecar по line-oriented `v1` stdio RPC. Выбор моделей, классификация ошибок и cooldown policy должны оставаться в Rust.
- Текущий переход касается server/runtime. Desktop UI в `plugins/roles/` не меняй без согласования и локальной проверки UI.

## Контракт OpenCode

- Сверяй вызовы API с контрактом из `plugin.toml` и закреплёнными официальными декларациями, которые загружает `scripts/build.sh --typecheck`.
- Оставляй оконный UI в CommonJS-плагине на `@opencode/plugin` и `@opencode/ui`. Получай сервисы через контекст окна. Рендер возвращает узлы синхронно, а после завершения асинхронных действий обновляй представление.
- Настройки редактируются в `settings-panel.js`. Сохранённые значения OpenCode имеют приоритет перед исходными параметрами локального OpenCode.

## Репозитории и выпуски

- Основной репозиторий - Forgejo `e.remezov/opencode-roles`: коммиты, ветки и теги отправляй туда. После проверки `main` job `release` в `.forgejo/workflows/ci.yml` повышает patch-версию, создаёт тег и релиз. Коммит без выпуска помечай `[skip ci]`.
- GitHub `drode1/opencode-roles` - зеркало. Forgejo отправляет в него ветки и теги по SSH, а `.github/workflows/github-release.yml` публикует релиз по тегу. Напрямую в GitHub не отправляй: зеркало перезапишет изменения.

## Локализация

- Используй `I18n.T` и каталоги `plugins/roles/locales/ru.json` и `en.json`.
- При изменении сообщений сохраняй одинаковые ключи, параметры подстановки и формы множественного числа. Не переводи идентификаторы команд, RPC и моделей.

## Проверка и поставка

- `npm run check` - единая локальная и CI-проверка. Тесты должны вызывать реализацию плагина и проверять наблюдаемое поведение.
- `scripts/build.sh` проверяет манифест и синтаксис, а в режиме `--typecheck` проверяет код по закреплённым декларациям OpenCode. `scripts/build-server.sh` собирает сервер из того же тега.
- Поставкой служит release tag `vX.Y.Z` (исходный каталог `plugins/roles` в нём). OpenCode подключает плагин из Git-пакета по `git+ssh` с точным тегом; не копируй каталог вручную, не используй `opencode-desktop --plugin-dir` и не удаляй каталоги плагина. Откат — смена тега в той же записи `package` в `opencode.json`.
- Сборка называется `bundle`. Не добавляй в `package.json` скрипты `build`, `prepare`, `prepack`, `install`, `preinstall`, `postinstall`: при установке из Git npm тогда запускает вложенный `npm install`, а OpenCode его не выполняет и не загружает плагин.

## Sidecar в теге

OpenCode ставит плагин из Git без сборки, поэтому тег должен содержать `dist/sidecar/darwin-arm64` и `dist/sidecar/linux-x64`. После любой правки в `src/*.rs` или `Cargo.*` запустите на Mac `node .deploy/tag-sidecars.mjs build` и закоммитьте подготовленные файлы. Выпуск останавливается на `node .deploy/tag-sidecars.mjs check`, если файла нет или он старше исходников Rust.

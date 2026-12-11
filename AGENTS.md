## Проектные соглашения

- Публичный контракт `options` описан в `src/index.ts`: `roles`, `agentRoles`, `fallback`, `fallbackRevertPolicy`, `codexAccountOrder`. Изменять его только при необходимости и с сохранением существующих конфигураций.
- Исходники TypeScript находятся в `src/`; сборка создаёт `dist/server.mjs` и `dist/roles.wasm`. Пакет `@opencode/plugin/rpc` предоставляется runtime OpenCode и остаётся внешним.
- Поведенческие проверки TypeScript запускаются через Bun, Rust-логику — через Cargo. `npm run check` выполняет сборку, тесты и проверку версий.
- Версии package.json и package-lock.json синхронизируются через `.version-bump.json`; release-коммит включает артефакты из `dist/`.
- Плагин устанавливается по точному тегу `vX.Y.Z`; публикация в ветку `opencode-dist` не используется.

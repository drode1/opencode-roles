# OpenCode Roles

Плагин для OpenCode 2.4.4. Команда `/role <имя>` выбирает первую доступную модель в цепочке. После подходящей ошибки провайдера следующий запрос может использовать резервную модель. Плагин не повторяет предыдущий ход. После cooldown он может вернуть исходную модель и вариант. `/role off` отключает fallback для сессии.

## Установка

Добавь пакет в `plugins` файла `opencode.jsonc`. Для закрытого репозитория Git должен иметь доступ по SSH.

```jsonc
{
  "plugins": [
    {
      "package": "git+https://github.com/drode1/opencode-roles.git#opencode-dist",
      "options": {
        "roles": { "review": ["openai/gpt-6.1-terra:high", "cursor/grok-4.7:high"] },
        "agentRoles": { "code-review-agent": "review" },
        "fallback": true,
        "fallbackRevertPolicy": "cooldown-expiry"
      }
    }
  ]
}
```

`agentRoles` связывает имя агента с ключом в `roles`. При первом запросе агента плагин выбирает первую доступную модель и применяет ту же цепочку при fallback. В `dotfiles` `opencode-sync` строит эту связь из `model: "@роль"` в Markdown агента. Ручная команда `/role` для такого агента не нужна.

`fallbackRevertPolicy: "never"` оставляет резервную модель. Установленный пакет содержит JavaScript и WASM. Rust, Bun CLI и Docker для его запуска не нужны.

### Очередь аккаунтов Codex

В `options.codexAccountOrder` укажи подписи аккаунтов OpenCode в порядке расходования квоты. Можно указать полную подпись или однозначную часть адреса до `@`. Без этого параметра OpenCode использует выбранное вручную подключение.

```json
{
  "codexAccountOrder": ["primary", "secondary", "reserve"]
}
```

Очередь применяется к основным запросам Codex через HTTP и WebSocket. При подтверждённом лимите плагин откладывает этот аккаунт и просит OpenCode повторить запрос на следующем. После паузы аккаунт снова участвует в выборе. Плагин использует сохранённые входы Codex browser и device code. Глобальный активный аккаунт не меняется.

## Сборка

```bash
bun run build
bun run test
```

Для локальной сборки нужен Rust с target `wasm32-unknown-unknown` или Docker. Статические проверки CI: `cargo fmt --check`, Clippy для native и WASM, Rust-тесты, сборка Bun и проверка выбора модели из собранного пакета.

Workflow использует `actions/checkout` из каталога Forgejo. Rust и Bun устанавливаются в контейнере runner из официальных дистрибутивов. Сборке не нужны зеркала сторонних Actions.

Forgejo читает workflow из `.github/workflows/ci.yml`. После успешной сборки `main` на `git.example.com` workflow публикует пакет в `opencode-dist` обычным push. Публикация не создаёт тегов и не перезаписывает историю ветки. Для неё Actions должен иметь право записи в репозиторий. При зеркалировании в GitHub передавай `main` и `opencode-dist`. Тот же workflow на GitHub проверит сборку, но не станет публиковать второй пакет.

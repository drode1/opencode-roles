# OpenCode Roles Server

Серверный плагин ролей для OpenCode, который использует Rune.

Умеет:

- выбирать роль командой `/role <name>`;
- автоматически применять `agentRoles` к именованным агентам;
- выполнять сообщение на роли один ход: `@fixer исправь тест`;
- возвращать прежнюю модель после ответа;
- переключаться по резервной цепочке при ошибке провайдера.

**Демонстрация: выбор роли для сессии**

В примере для роли `fixer` задана модель `demo/code:high`. Тестовый сценарий Bun печатает команду, вызывает обработчик `/role` из `dist/server.mjs` с синтетическим каталогом и выводит запись плагина из хранилища в памяти. На снимке терминала видно, что плагин сохранил модель `demo/code` с вариантом `high`.

![Вывод терминала после /role fixer: роль fixer, модель demo/code#high](docs/screenshots/role-fixer.png)

Элемент цепочки роли записывается как `provider/model:effort`. Модель провайдера, чей id сам начинается с `@` (например, роль OMP `omp/@slow` из плагина `opencode-omp-acp`), тоже допустима, в том числе с effort: `omp/@slow:high`. Id вида `provider/model@tag` без `#` по-прежнему не принимается.

Установка: указывайте в `plugins` файла `opencode.json` точный тег `vX.Y.Z`, например `git+https://github.com/drode1/opencode-roles-server.git#v0.2.1`. Перед обновлением сверьте опубликованный тег и исходный SHA:

```sh
git ls-remote origin 'refs/tags/vX.Y.Z' 'refs/tags/vX.Y.Z^{}'
git fetch --no-tags origin vX.Y.Z
git show -s --format='%H %P' FETCH_HEAD
```

Для аннотированного тега запись `^{}` — SHA релизного коммита, а его родитель — проверенный исходный коммит. Не используйте ветку `opencode-dist`. Пакету нужен `@opencode/plugin/rpc` из runtime OpenCode; он не входит в зависимости.

Сборка и проверки:

```sh
npm ci
npm run check
```

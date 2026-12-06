const plugin = require("@opencode/plugin")
const { parseConfig } = require("./role-settings.js")

module.exports = plugin.defineWindow((ctx) => {
  const dialog = ctx.GetService("Dialog")
  const store = ctx.GetService("Store")
  const sessions = ctx.GetService("Sessions")
  const config = store.Value("config", '{"roles":[],"agentRoles":{}}')
  const selection = store.SessionValue("selection", "")

  ctx.AddCommand({
    id: "settings", title: "Настроить роли", slash: { name: "roles" },
    run: async () => {
      const original = config.Get()
      let draft = original
      while (true) {
        const text = await dialog.PromptAsync({
          title: "Настройки ролей (JSON)", initial: draft, confirmLabel: "Сохранить",
          body: "roles: массив ролей с name, fallback и необязательным списком models. agentRoles: соответствие имён агентов ролям.",
        })
        if (text == null) return
        if (config.Get() !== original) {
          await dialog.AlertAsync({ title: "Настройки изменились в другом окне", body: "Откройте настройки заново." })
          return
        }
        try {
          config.Set(JSON.stringify(parseConfig(text)))
          return
        } catch (error) {
          draft = text
          await dialog.AlertAsync({ title: "Настройки не сохранены", body: String(error) })
        }
      }
    },
  })

  ctx.AddCommand({
    id: "select", title: "Выбрать роль сессии", slash: { name: "role" }, requiresSession: true,
    run: async () => {
      const session = sessions.Routed()
      if (!session) return
      const { roles } = parseConfig(config.Get())
      const name = await dialog.SelectAsync({
        title: "Роль сессии", body: "Выбор сохраняет роль. Модель сессии не меняется.",
        value: selection.Get(session.id),
        options: [{ label: "Без роли", value: "" }, ...roles.map(role => ({
          value: role.name, label: role.name, description: Array.from(new Set(role.models ?? role.fallback)).join(", "),
        }))],
      })
      if (name == null) return
      const active = sessions.Routed()
      if (active?.serverId !== session.serverId || active.id !== session.id) return
      if (!name || parseConfig(config.Get()).roles.some(role => role.name === name)) selection.Set(session.id, name)
    },
  })
})

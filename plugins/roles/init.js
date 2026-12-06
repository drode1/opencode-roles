const plugin = require("@opencode/plugin")
const ui = require("@opencode/ui")
const { registerPanel } = require("./settings-panel.js")
const { parseConfig } = require("./role-settings.js")

module.exports = plugin.defineWindow((ctx) => {
  const dialog = ctx.GetService("Dialog")
  const store = ctx.GetService("Store")
  const sessions = ctx.GetService("Sessions")
  const config = store.Value("config", '{"roles":[],"agentRoles":{}}')
  const selection = store.SessionValue("selection", "")

  const open = registerPanel(ctx, ui, config)
  ctx.AddCommand({
    id: "settings", title: "Настроить роли", slash: { name: "roles" },
    run: open,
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

const plugin = require("@opencode/plugin")
const ui = require("@opencode/ui")
const { registerPanel } = require("./settings-panel.js")
const { parseConfig } = require("./role-settings.js")

module.exports = plugin.defineWindow((ctx) => {
  const dialog = ctx.GetService("Dialog")
  const store = ctx.GetService("Store")
  const sessions = ctx.GetService("Sessions")
  const saved = store.Value("config", "")
  const config = {
    ...saved,
    Get() {
      if (saved.Get()) return saved.Get()
      const response = ctx.GetService("Server").Resource("/api/config", 0, false, { server: "local" })
      if (response.status !== "ready") throw Error(response.status === "loading" ? "Загрузка ролей…" : "Не удалось загрузить настройки OpenCode.")
      const documents = response.json?.data ?? response.json
      if (!Array.isArray(documents)) throw Error("Некорректный ответ конфигурации OpenCode.")
      let options
      for (const doc of documents) for (const entry of doc.info?.plugins ?? []) {
        if (typeof entry.package === "string" && /(?:^|\/)opencode-roles(?:\.git)?(?:#|$)/.test(entry.package) && entry.options?.roles) options = entry.options
      }
      return JSON.stringify({
        roles: Object.entries(options?.roles ?? {}).map(([name, fallback]) => ({name, fallback})),
        agentRoles: options?.agentRoles ?? {},
      })
    },
    /** @param {string} text */
    Set(text) { saved.Set(text) },
  }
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
      let roles
      try { roles = parseConfig(config.Get()).roles } catch (error) { await dialog.AlertAsync({title:"Roles",body:String(error)}); return }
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

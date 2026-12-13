const plugin = require("@opencode/plugin")
const ui = require("@opencode/ui")
const { registerPanel } = require("./settings-panel.js")
const { parseConfig, resolveRole } = require("./role-settings.js")

module.exports = plugin.defineWindow((ctx) => {
  const i18n=ctx.GetService("I18n")
  /** @param {string} key @param {Record<string,string>} [args] */
  const tr=(key,args)=>i18n.T(key,args)
  const dialog = ctx.GetService("Dialog")
  const store = ctx.GetService("Store")
  const sessions = ctx.GetService("Sessions")
  const saved = store.Value("config", "")
  const config = {
    ...saved,
    Get() {
      if (saved.Get()) return saved.Get()
      const response = ctx.GetService("Server").Resource("/api/config", 0, false, { server: "local" })
      if (response.status !== "ready") throw Error(response.status === "loading" ? tr("loading") : tr("loadError"))
      const documents = response.json?.data ?? response.json
      if (!Array.isArray(documents)) throw Error(tr("badConfig"))
      let options
      for (const doc of documents) for (const entry of doc.info?.plugins ?? []) {
        if (typeof entry.package === "string" && /(?:^|\/)opencode-roles(?:-server)?(?:\.git)?(?:#|$)/.test(entry.package) && entry.options?.roles) options = entry.options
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
    id: "settings", title: tr("configure"), slash: { name: "roles" },
    run: open,
  })

  ctx.AddCommand({
    id: "select", title: tr("select"), slash: { name: "role" }, requiresSession: true,
    run: async () => {
      const session = sessions.Routed()
      if (!session) return
      let settings, roles
      try { settings = parseConfig(config.Get(),tr); roles = settings.roles } catch (error) { await dialog.AlertAsync({title:"Roles",body:String(error)}); return }
      const name = await dialog.SelectAsync({
        title: tr("sessionRole"), body: tr("hint"),
        value: selection.Get(session.id),
        options: [{ label: tr("noRole"), value: "" }, ...roles.map(role => ({
          value: role.name, label: role.name, description: (() => { const source = resolveRole(settings, role.name, tr); return Array.from(new Set(source.models ?? source.fallback)).join(", ") })(),
        }))],
      })
      if (name == null) return
      const active = sessions.Routed()
      if (active?.serverId !== session.serverId || active.id !== session.id) return
      if (!name || parseConfig(config.Get(),tr).roles.some(role => role.name === name)) selection.Set(session.id, name)
    },
  })
})

import plugin from "@opencode/plugin"
import { rpc } from "./role-settings"
import { createRoleEditor } from "./settings-panel"

export default plugin.defineWindow((ctx) => {
  const dialog = ctx.GetService("Dialog")
  const sessions = ctx.GetService("Sessions")
  const server = ctx.GetService("Server")
  const tr = (key: string) => ctx.GetService("I18n").T(key)
  let disposed = false
  ctx.Disposing.Connect(() => {
    disposed = true
  })
  const editor = createRoleEditor(ctx, () => {
    if (!disposed) page.Refresh()
  })
  const page = ctx.AddSettingsPage({
    id: "settings",
    title: "Roles",
    icon: "agent-roles",
    description: tr("panelDescription"),
    render: editor,
  })
  ctx.AddCommand({
    id: "settings",
    title: tr("configure"),
    slash: { name: "roles" },
    run: () => ctx.GetService("Layout").OpenSettings("settings"),
  })
  ctx.AddCommand({
    id: "select",
    title: tr("select"),
    slash: { name: "role" },
    requiresSession: true,
    run: async () => {
      const session = sessions.Routed()
      if (!session) return
      const id = session.id,
        options = { server: session.serverId, directory: session.directory }
      const current = () => {
        const active = sessions.Routed()
        return (
          !disposed &&
          active?.id === id &&
          active.serverId === options.server &&
          active.directory === options.directory
        )
      }
      try {
        const snapshot = await rpc(server, "overview", { sessionID: id }, options)
        if (!current()) return
        const chosen = await dialog.SelectAsync({
          title: tr("sessionRole"),
          body: tr("hint"),
          value: snapshot.session?.role || "",
          options: [
            { value: "", label: tr("noRole") },
            ...snapshot.roles.map((role) => ({
              label: role.name,
              value: role.name,
              description: role.models.join(", "),
            })),
          ],
        })
        if (!current() || chosen == null) return
        if (chosen === "") {
          const response = await server.RequestAsync(
            "POST",
            "/api/session/" + encodeURIComponent(id) + "/command",
            { name: "role", text: "off" },
            options,
          )
          if (!response.ok) throw Error()
        } else if (snapshot.roles.some((role) => role.name === chosen)) {
          const updated = await rpc(server, "select", { sessionID: id, role: chosen }, options)
          if (updated.session?.role !== chosen) throw Error()
        }
      } catch {
        if (current()) await dialog.AlertAsync({ title: "Roles", body: tr("selectionFailed") })
      }
    },
  })
})

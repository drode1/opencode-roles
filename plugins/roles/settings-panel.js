const { parseConfig } = require("./role-settings.js")

/** @param {WindowContext} ctx @param {string} original */
function createDraft(ctx, original) {
  const i18n=ctx.GetService("I18n")
  /** @param {string} key @param {Record<string,string>} [args] */
  const tr=(key,args)=>i18n.T(key,args)
  const config = parseConfig(original,tr)
  /** @param {import("./role-settings.js").Role} source */
  function editRole(source) {
    return {
      source, name: ctx.CreateEditor(source.name),
      fallback: source.fallback.map(model => ctx.CreateEditor(model)),
      models: source.models?.map(model => ctx.CreateEditor(model)),
    }
  }
  const roles = config.roles.map(editRole)
  const agents = Object.entries(config.agentRoles).map(([agent, name]) => ({
    agent: ctx.CreateEditor(agent), role: roles.find(role => role.source.name === name),
  }))
  function serialize() {
    const names = agents.map(binding => binding.agent.Text())
    if (new Set(names).size !== names.length) throw new Error(tr("duplicateAgent"))
    const text = JSON.stringify({
      ...config,
      roles: roles.map(role => ({
        ...role.source, name: role.name.Text(), fallback: role.fallback.map(model => model.Text()),
        models: role.models?.map(model => model.Text()),
      })),
      agentRoles: Object.fromEntries(agents.map(({ agent, role }) => [agent.Text(), role?.name.Text()])),
    })
    parseConfig(text,tr)
    return text
  }
  return { original, roles, agents, editRole, serialize, hasSavedLists: config.roles.some(role => role.models !== undefined), error: "" }
}

/** @param {WindowContext} ctx @param {UiLibrary} ui @param {StoreValue<string>} config */
function registerPanel(ctx, ui, config) {
  const i18n=ctx.GetService("I18n")
  /** @param {string} key @param {Record<string,string>} [args] */
  const tr=(key,args)=>i18n.T(key,args)
  const layout = ctx.GetService("Layout")
  const open = () => layout.OpenPanel("settings")
  /** @type {Map<string | null, ReturnType<typeof createDraft>>} */
  const drafts = new Map()
  /** @param {string | null} sessionId @param {Contribution} surface */
  function renderEditor(sessionId, surface) {
    /** @param {string} text @param {() => void} action */
    function button(text, action) {
      return ui.button({ text, size: "small", onPress: () => { action(); surface.Refresh() } })
    }
    /** @template T @param {T[]} items @param {number} index */
    function arrows(items, index) {
      /** @param {number} to */
      const move = to => { const [item] = items.splice(index, 1); items.splice(to, 0, item) }
      return [
        index > 0 && button("↑", () => move(index - 1)),
        index + 1 < items.length && button("↓", () => move(index + 1)),
      ]
    }
    /** @param {string} title @param {Editor[]} models */
    function modelList(title, models) {
      return ui.col({ gap: 4 }, [ui.text(title), ...models.map((editor, index) =>
        ui.row({ gap: 2 }, [
          ui.field({ editor, grow: 1, label: title, placeholder: "provider/model[:variant]" }),
          ...arrows(models, index), button("×", () => models.splice(index, 1)),
        ])), button(tr("addModel"), () => models.push(ctx.CreateEditor("")))])
    }

    let draft = drafts.get(sessionId)
    if (!draft) {
      try {
        draft = createDraft(ctx, config.Get())
        drafts.set(sessionId, draft)
      } catch (error) { return ui.text(String(error), { role: "alert" }) }
    }
    const current = draft
    const { roles, agents } = current
    /** @param {() => string} serialize */
    function persist(serialize) {
      try {
        if (config.Get() !== current.original) throw new Error(tr("changed"))
        config.Set(serialize())
        drafts.delete(sessionId)
      } catch (error) { current.error = String(error) }
    }
    return ui.col({ scrollY: true, gap: 8, pad: 8 }, [
      ui.text(tr("settings")),
      ...roles.map((role, index) => ui.col({ gap: 4 }, [
        ui.field({ editor: role.name, label: tr("roleName"), placeholder: tr("roleName") }),
        ui.row({}, [...arrows(roles, index), button(tr("remove"), () => {
          roles.splice(index, 1)
          for (let i = agents.length - 1; i >= 0; i--) if (agents[i].role === role) agents.splice(i, 1)
        })]),
        modelList("Fallback", role.fallback),
        role.models ? modelList(role.models.length ? tr("manual") : tr("emptyList"), role.models) : ui.text(tr("inherit")),
        role.models ? button(tr("useFallback"), () => { role.models = undefined }) :
          button(tr("setList"), () => {
            role.models = Array.from(new Set(role.fallback.map(model => model.Text())), model => ctx.CreateEditor(model))
          }),
        ui.text(tr("roleAgents")),
        ...agents.filter(binding => binding.role === role).map(binding => ui.row({}, [
          ui.field({ editor: binding.agent, grow: 1, label: tr("agentName"), placeholder: tr("agentName") }),
          button(tr("unlink"), () => agents.splice(agents.indexOf(binding), 1)),
        ])),
        button(tr("link"), () => agents.push({ agent: ctx.CreateEditor(""), role })),
        ui.divider({}),
      ])),
      button(tr("add"), () => roles.push(current.editRole({ name: "", fallback: [""] }))),
      current.error && ui.text(current.error, { role: "alert" }),
      current.hasSavedLists && button(tr("reset"), () => persist(() => {
        const saved = parseConfig(current.original,tr)
        for (const role of saved.roles) delete role.models
        return JSON.stringify(saved)
      })),
      ui.row({}, [button(tr("save"), () => persist(current.serialize)), button(tr("cancel"), () => drafts.delete(sessionId))]),
    ])
  }

  const panel = ctx.AddPanel({
    id: "settings", title: "Roles", icon: "agent-roles", description: tr("panelDescription"), pane: "side",
    onClose: ({ sessionId }) => { drafts.delete(sessionId) },
    render: (_view, { sessionId }) => renderEditor(sessionId, panel),
  })
  const dialog = ctx.AddDialog({
    id: "settings", title: "Roles", size: "large",
    render: () => renderEditor(null, dialog),
    onDismiss: () => { drafts.delete(null) },
  })
  ctx.AddSlot({
    id: "open-settings", at: "session.panel.end",
    render: () => ui.button({ text: "Roles", icon: "settings", size: "small", onPress: open }),
  })
  return () => {
    if (ctx.GetService("Sessions").Routed()) return open()
    drafts.delete(null)
    ctx.GetService("Dialog").Open("settings")
  }
}

module.exports = { registerPanel }

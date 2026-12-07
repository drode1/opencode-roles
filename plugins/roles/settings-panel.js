const { parseConfig } = require("./role-settings.js")

/** @typedef {{source: import("./role-settings.js").Role, name: Editor, fallback: Editor[], models: Editor[] | undefined, link?: DraftRole}} DraftRole */
/** @param {WindowContext} ctx @param {string} original */
function createDraft(ctx, original) {
  const i18n=ctx.GetService("I18n")
  /** @param {string} key @param {Record<string,string>} [args] */
  const tr=(key,args)=>i18n.T(key,args)
  const config = parseConfig(original,tr)
  /** @param {import("./role-settings.js").Role} source @returns {DraftRole} */
  function editRole(source) {
    return {
      source, name: ctx.CreateEditor(source.name),
      fallback: (source.fallback ?? []).map(model => ctx.CreateEditor(model)),
      models: source.models?.map(model => ctx.CreateEditor(model)),
    }
  }
  const roles = config.roles.map(editRole)
  for (const role of roles) if (role.source.sourceRole) role.link = roles.find(item => item.source.name === role.source.sourceRole)
  const agents = Object.entries(config.agentRoles).map(([agent, name]) => ({
    agent: ctx.CreateEditor(agent), role: roles.find(role => role.source.name === name),
  }))
  function serialize() {
    const names = agents.map(binding => binding.agent.Text())
    if (new Set(names).size !== names.length) throw new Error(tr("duplicateAgent"))
    const text = JSON.stringify({
      ...config,
      roles: roles.map(role => role.link ? ({ ...role.source, name: role.name.Text(), sourceRole: role.link.name.Text() }) : ({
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
  /** @param {View} view @param {string | null} sessionId @param {Contribution} surface */
  function renderEditor(view, sessionId, surface) {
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
    /** @param {string} title @param {Editor[]} models @param {string} group */
    function modelList(title, models, group) {
      return ui.col({ gap: 4 }, [ui.text(title), ui.row({fill:"surface-2", px:8, py:8}, [ui.text("", {w:12}), ui.text(tr("provider"), {grow:1, weight:"semibold"}), ui.text(tr("model"), {grow:1, weight:"semibold"})]), ...models.map((editor, index) =>
        ui.dropZone({key:group+"-"+index, group, onDrop:view.Handler(event => {
          const from = Number(event.data)
          if (!Number.isInteger(from) || from < 0 || from >= models.length || from === index) return
          const target = models[index]
          const [item] = models.splice(from, 1)
          models.splice(models.indexOf(target) + (event.placement === "after" || (event.placement === "inside" && from < index) ? 1 : 0), 0, item)
          surface.Refresh()
        })}, [ui.dragItem({group, data:String(index)}, [ui.row({ gap: 2 }, [
          ui.text("⠿", {w:12, color:"text-weak"}),
          ui.col({grow:1, shrink:true}, [ui.row({gap:8}, [
            ui.text(editor.Text().split("/")[0] || "-", {grow:1, wrap:true}),
            ui.text(editor.Text().split("/").slice(1).join("/") || "-", {grow:1, wrap:true}),
          ]), ui.field({ editor, grow: 1, label: title, placeholder: "provider/model[:variant]" })]),
          ...arrows(models, index), button("×", () => models.splice(index, 1)),
        ])])])), button(tr("addModel"), () => models.push(ctx.CreateEditor(""))), ui.button({text:tr("catalog"), size:"small", onPress:async () => {
          const entries = ctx.GetService("Models").List()
          const value = await ctx.GetService("Dialog").SelectAsync({title:tr("catalog"), placeholder:tr("catalog"), options:entries.map(item => ({value:item.providerId+"/"+item.modelId, label:item.name, description:item.providerId+"/"+item.modelId}))})
          if (value) {
            if (models.length === 1 && !models[0].Text()) models[0].SetText(value)
            else models.push(ctx.CreateEditor(value))
          }
          surface.Refresh()
        }})])
    }
    /** @param {string} title @param {Editor[]} models */
    function linkedList(title, models) {
      return ui.col({gap:4}, [ui.text(title), ui.row({fill:"surface-2", px:8, py:8}, [
        ui.text(tr("provider"), {grow:1, weight:"semibold"}), ui.text(tr("model"), {grow:1, weight:"semibold"}),
      ]), ...models.map(editor => {
        const [provider, ...model] = editor.Text().split("/")
        return ui.row({fill:"surface-1", px:8, py:8}, [ui.text(provider, {grow:1, wrap:true}), ui.text(model.join("/"), {grow:1, wrap:true})])
      })])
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
    return ui.col({ h: "full", scrollY: true, gap: 8, pad: 8 }, [
      ui.text(tr("settings")),
      ...roles.map((role, index) => ui.col({ gap: 4 }, [
        ui.text(role.name.Text(), {role:"heading", size:18, weight:"semibold"}),
        ui.field({ editor: role.name, label: tr("roleName"), placeholder: tr("roleName") }),
        ui.row({}, [...arrows(roles, index), button(tr("remove"), () => {
          if (roles.some(item => item.link === role)) { current.error = tr("sourceInUse"); return }
          roles.splice(index, 1)
          for (let i = agents.length - 1; i >= 0; i--) if (agents[i].role === role) agents.splice(i, 1)
        })]),
        role.link ? (() => {
          let source = role.link
          while (source.link) source = source.link
          return ui.col({gap:4}, [ui.text(tr("linkedTo", {value:role.link.name.Text()})), linkedList(tr("linkedFallback"), source.fallback),
            ...(source.models ? [linkedList(source.models.length ? tr("manual") : tr("emptyList"), source.models)] : [ui.text(tr("inherit"))])])
        })() : ui.col({}, [
        modelList("Fallback", role.fallback, "fallback-"+index),
        role.models ? modelList(role.models.length ? tr("manual") : tr("emptyList"), role.models, "manual-"+index) : ui.text(tr("inherit")),
        role.models ? button(tr("useFallback"), () => { role.models = undefined }) :
          button(tr("setList"), () => {
            role.models = Array.from(new Set(role.fallback.map(model => model.Text())), model => ctx.CreateEditor(model))
          }),
        ]),
        ui.text(tr("roleAgents")),
        ...agents.filter(binding => binding.role === role).map(binding => ui.row({}, [
          ui.field({ editor: binding.agent, grow: 1, label: tr("agentName"), placeholder: tr("agentName") }),
          button(tr("unlink"), () => agents.splice(agents.indexOf(binding), 1)),
        ])),
        button(tr("link"), () => agents.push({ agent: ctx.CreateEditor(""), role })),
        ui.divider({}),
      ])),
      button(tr("add"), () => roles.push(current.editRole({ name: "", fallback: [""] }))),
      ...roles.map(role => button(tr("linkRole", {value:role.name.Text()}), () => {
        const linked = current.editRole({name:"", sourceRole:role.name.Text()})
        linked.link = role
        roles.push(linked)
      })),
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
    render: (view, { sessionId }) => renderEditor(view, sessionId, panel),
  })
  const dialog = ctx.AddDialog({
    id: "settings", title: "Roles", size: "large",
    render: view => renderEditor(view, null, dialog),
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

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

  /** @typedef {{base:string,name:string,provider:string,variants:string[]}} CatalogModel */
  /** @returns {CatalogModel[]} */
  function catalog() {
    try {
      const resource = ctx.GetService("Server").Resource("/api/model", 0, false)
      if (resource?.status !== "ready") return []
      const models = resource.json?.data ?? resource.json
      if (!Array.isArray(models)) return []
      /** @type {CatalogModel[]} */
      const result = []
      for (const model of models) {
        if (model?.type !== "chat" || !Array.isArray(model.variants)) continue
        /** @type {string[]} */
        const variants = []
        for (const variant of model.variants) if (typeof variant.id === "string") variants.push(variant.id)
        result.push({
          base: String(model.providerID) + "/" + String(model.modelID),
          name: String(model.name || model.modelID),
          provider: String(model.providerName || model.providerID),
          variants,
        })
      }
      return result
    } catch { return [] }
  }

  /** @param {CatalogModel[]} models @param {string} value */
  function modelOptions(models, value) {
    const options = models.flatMap(model => [
      { value: model.base, label: model.name + " · " + model.provider + " · " + tr("defaultEffort") },
      ...model.variants.map(variant => ({
        value: model.base + ":" + variant,
        label: model.name + " · " + variant,
      })),
    ])
    if (value && !options.some(option => option.value === value))
      options.unshift({ value, label: value })
    return options
  }

  /** @param {View} view @param {string | null} sessionId @param {{Refresh:()=>void}} surface */
  function renderEditor(view, sessionId, surface) {
    /** @param {string} text @param {() => void} action @param {object} [props] */
    function button(text, action, props = {}) {
      return ui.button({ text, size: "small", onPress: () => { action(); surface.Refresh() }, ...props })
    }
    /** @param {(event: UiEvent) => void} fn @returns {UiHandler} */
    const handler = fn => (typeof view?.Handler === "function" ? view.Handler(fn) : fn)
    /** @template T @param {T[]} items @param {number} index */
    function arrows(items, index) {
      /** @param {number} to */
      const move = to => { const [item] = items.splice(index, 1); items.splice(to, 0, item) }
      return [
        index > 0 && button("↑", () => move(index - 1)),
        index + 1 < items.length && button("↓", () => move(index + 1)),
      ].filter(Boolean)
    }
    const models = catalog()
    /** Bordered table of rows. @param {UiNode[]} rows */
    function table(rows) {
      return ui.col({ w: "full", radius: 6, clip: true, border: "border-weak", borderWidth: 1 },
        rows.flatMap((row, index) => index ? [ui.divider({}), row] : [row]))
    }
    /** @param {string} title @param {Editor[]} list @param {string} group */
    function modelList(title, list, group) {
      const rows = list.map((editor, index) =>
        ui.dropZone({key:group+"-"+index, group, onDrop:handler(event => {
          const from = Number(event.data)
          if (!Number.isInteger(from) || from < 0 || from >= list.length || from === index) return
          const target = list[index]
          const [item] = list.splice(from, 1)
          list.splice(list.indexOf(target) + (event.placement === "after" || (event.placement === "inside" && from < index) ? 1 : 0), 0, item)
          surface.Refresh()
        })}, [ui.dragItem({group, data:String(index)}, [
          ui.row({ w: "full", align: "center", gap: 8, px: 8, py: 6, fill: "surface-1" }, [
            ui.text("⠿", { w: 12, shrink: false, color: "text-weak" }),
            models.length
              ? ui.select({
                  grow: 1, value: editor.Text(), label: title,
                  options: [{ value: "", label: tr("pickModel") }, ...modelOptions(models, editor.Text())],
                  onChange: handler(event => { if (event.value !== undefined) editor.SetText(event.value); surface.Refresh() }),
                })
              : ui.field({ editor, grow: 1, label: title, placeholder: "provider/model[:variant]" }),
            ui.row({ gap: 2, shrink: false }, [...arrows(list, index), button("×", () => {
              list.splice(index, 1)
              if (group.startsWith("fallback") && !list.length) list.push(ctx.CreateEditor(""))
            })]),
          ]),
        ])]))
      return ui.col({ gap: 6 }, [
        ui.text(title, { role: "heading", size: 12, weight: "semibold", color: "text-weak" }),
        table(rows),
        ui.row({ gap: 6 }, [button(tr("addModel"), () => list.push(ctx.CreateEditor("")), { icon: "plus", variant: "submit" }),
          ui.button({text:tr("catalog"), size:"small", onPress:async () => {
            const entries = models.length
              ? models.flatMap(item => [{value:item.base,label:item.name+" · "+item.provider+" · "+tr("defaultEffort")},
                  ...item.variants.map(/** @param {string} variant */ variant => ({value:item.base+":"+variant,label:item.name+" · "+variant}))])
              : ctx.GetService("Models").List().map((/** @type {any} */ item) => ({value:item.providerId+"/"+item.modelId, label:item.name, description:item.providerId+"/"+item.modelId}))
            const value = await ctx.GetService("Dialog").SelectAsync({title:tr("catalog"), placeholder:tr("catalog"), options:entries})
            if (value) {
              if (list.length === 1 && !list[0].Text()) list[0].SetText(value)
              else list.push(ctx.CreateEditor(value))
            }
            surface.Refresh()
          }})]),
      ])
    }
    /** @param {string} title @param {Editor[]} list */
    function linkedList(title, list) {
      return ui.col({gap:6}, [ui.text(title, { role: "heading", size: 12, weight: "semibold", color: "text-weak" }),
        ui.row({fill:"surface-2", px:8, py:8}, [
          ui.text(tr("provider"), {grow:1, weight:"semibold"}), ui.text(tr("model"), {grow:1, weight:"semibold"}),
        ]),
        ui.col({ w: "full", radius: 6, clip: true, border: "border-weak", borderWidth: 1 }, list.map(editor => {
          const [provider, ...model] = editor.Text().split("/")
          return ui.row({fill:"surface-1", px:8, py:6}, [ui.text(provider, {grow:1, wrap:true}), ui.text(model.join("/"), {grow:1, wrap:true})])
        }))])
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
    /** @param {DraftRole} role @param {number} index */
    function roleBlock(role, index) {
      const bindings = agents.filter(binding => binding.role === role)
      return ui.col({ w: "full", gap: 8 }, [
        ui.text(role.name.Text(), { role: "heading", size: 18, weight: "semibold" }),
        ui.row({ w: "full", align: "center", gap: 8 }, [
          ...arrows(roles, index),
          ui.field({ editor: role.name, grow: 1, label: tr("roleName"), placeholder: tr("roleName") }),
          ui.button({
            icon: "plus", variant: "submit", size: "small", w: 32, label: tr("addModel"), help: tr("addModel"),
            onPress: handler(() => { if (!role.link) role.fallback.push(ctx.CreateEditor("")); surface.Refresh() }),
          }),
          ui.button({
            icon: "trash", variant: "danger", size: "small", label: tr("remove"), help: tr("remove"),
            onPress: handler(() => {
              if (roles.some(item => item.link === role)) { current.error = tr("sourceInUse"); return }
              roles.splice(index, 1)
              for (let i = agents.length - 1; i >= 0; i--) if (agents[i].role === role) agents.splice(i, 1)
              surface.Refresh()
            }),
          }),
        ]),
        role.link ? (() => {
          let source = role.link
          while (source.link) source = source.link
          return ui.col({gap:6}, [ui.text(tr("linkedTo", {value:role.link.name.Text()}), { color: "text-weak", size: 13 }), linkedList(tr("linkedFallback"), source.fallback),
            ...(source.models ? [linkedList(source.models.length ? tr("manual") : tr("emptyList"), source.models)] : [ui.text(tr("inherit"), { color: "text-weak", size: 13 })])])
        })() : ui.col({gap:8}, [
          modelList("Fallback", role.fallback, "fallback-"+index),
          role.models ? modelList(role.models.length ? tr("manual") : tr("emptyList"), role.models, "manual-"+index) : ui.text(tr("inherit"), { color: "text-weak", size: 13 }),
          ui.row({ gap: 6 }, [role.models ? button(tr("useFallback"), () => { role.models = undefined }) :
            button(tr("setList"), () => {
              role.models = Array.from(new Set(role.fallback.map(model => model.Text())), model => ctx.CreateEditor(model))
            })]),
        ]),
        ui.col({ gap: 6 }, [
          ui.text(tr("roleAgents"), { role: "heading", size: 12, weight: "semibold", color: "text-weak" }),
          bindings.length > 0 && table(bindings.map(binding => ui.row({ w: "full", align: "center", gap: 8, px: 8, py: 6, fill: "surface-1" }, [
            ui.field({ editor: binding.agent, grow: 1, label: tr("agentName"), placeholder: tr("agentName") }),
            ui.select({
              w: 150, shrink: false, label: tr("roleAgents"),
              value: String(binding.role ? roles.indexOf(binding.role) : -1),
              options: roles.map((item, at) => ({ value: String(at), label: item.name.Text() || tr("roleName") })),
              onChange: handler(event => {
                const target = event.value === undefined ? undefined : roles[Number(event.value)]
                if (target) binding.role = target
                surface.Refresh()
              }),
            }),
            button(tr("unlink"), () => agents.splice(agents.indexOf(binding), 1)),
          ]))),
          button(tr("link"), () => agents.push({ agent: ctx.CreateEditor(""), role }), { icon: "plus" }),
        ]),
        ui.divider({}),
      ])
    }
    return ui.col({ h: "full", scrollY: true, gap: 16, pad: 12 }, [
      ui.text(tr("settings"), { role: "heading", size: 18, weight: "semibold" }),
      ...roles.map(roleBlock),
      button(tr("add"), () => roles.push(current.editRole({ name: "", fallback: [""] })), { icon: "plus", variant: "submit" }),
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
      ui.row({ gap: 8, justify: "end" }, [
        button(tr("save"), () => persist(current.serialize), { variant: "submit" }),
        button(tr("cancel"), () => drafts.delete(sessionId), { variant: "outline" }),
      ]),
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

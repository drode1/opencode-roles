const { parseConfig } = require("./role-settings.js")

/** @param {WindowContext} ctx @param {string} original */
function createDraft(ctx, original) {
  const config = parseConfig(original)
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
    if (new Set(names).size !== names.length) throw new Error("Имя агента повторяется.")
    const text = JSON.stringify({
      ...config,
      roles: roles.map(role => ({
        ...role.source, name: role.name.Text(), fallback: role.fallback.map(model => model.Text()),
        models: role.models?.map(model => model.Text()),
      })),
      agentRoles: Object.fromEntries(agents.map(({ agent, role }) => [agent.Text(), role?.name.Text()])),
    })
    parseConfig(text)
    return text
  }
  return { original, roles, agents, editRole, serialize, hasSavedLists: config.roles.some(role => role.models !== undefined), error: "" }
}

/** @param {WindowContext} ctx @param {UiLibrary} ui @param {StoreValue<string>} config */
function registerPanel(ctx, ui, config) {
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
        ])), button("Добавить модель", () => models.push(ctx.CreateEditor("")))])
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
        if (config.Get() !== current.original) throw new Error("Настройки изменились. Нажмите «Отменить», чтобы перечитать их.")
        config.Set(serialize())
        drafts.delete(sessionId)
      } catch (error) { current.error = String(error) }
    }
    return ui.col({ scrollY: true, gap: 8, pad: 8 }, [
      ui.text("Настройки Roles"),
      ...roles.map((role, index) => ui.col({ gap: 4 }, [
        ui.field({ editor: role.name, label: "Имя роли", placeholder: "Имя роли" }),
        ui.row({}, [...arrows(roles, index), button("Удалить роль", () => {
          roles.splice(index, 1)
          for (let i = agents.length - 1; i >= 0; i--) if (agents[i].role === role) agents.splice(i, 1)
        })]),
        modelList("Fallback", role.fallback),
        role.models ? modelList(role.models.length ? "Ручной список" : "Ручной список пуст", role.models) : ui.text("Ручной список наследует fallback"),
        role.models ? button("Наследовать fallback", () => { role.models = undefined }) :
          button("Задать ручной список", () => {
            role.models = Array.from(new Set(role.fallback.map(model => model.Text())), model => ctx.CreateEditor(model))
          }),
        ui.text("Агенты роли"),
        ...agents.filter(binding => binding.role === role).map(binding => ui.row({}, [
          ui.field({ editor: binding.agent, grow: 1, label: "Имя агента", placeholder: "Имя агента" }),
          button("Отвязать", () => agents.splice(agents.indexOf(binding), 1)),
        ])),
        button("Привязать агента", () => agents.push({ agent: ctx.CreateEditor(""), role })),
        ui.divider({}),
      ])),
      button("Добавить роль", () => roles.push(current.editRole({ name: "", fallback: [""] }))),
      current.error && ui.text(current.error, { role: "alert" }),
      current.hasSavedLists && button("Сбросить все ручные списки", () => persist(() => {
        const saved = parseConfig(current.original)
        for (const role of saved.roles) delete role.models
        return JSON.stringify(saved)
      })),
      ui.row({}, [button("Сохранить", () => persist(current.serialize)), button("Отменить", () => drafts.delete(sessionId))]),
    ])
  }

  const panel = ctx.AddPanel({
    id: "settings", title: "Roles", icon: "settings", pane: "side",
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

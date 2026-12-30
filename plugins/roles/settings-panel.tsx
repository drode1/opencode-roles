import { rpc } from "./role-settings"

/** A role: its own chain of `models`, or the chain of the role named in `source`. */
export interface Entry {
  name: string
  models?: string[]
  source?: string
}
interface Draft {
  entries: Entry[]
  agentRoles: Record<string, string>
  revision: string
}
interface CatalogModel {
  type?: string
  providerID?: string
  modelID?: string
  variants?: { id: string }[]
}
/** The "add" field of one role's card: models or other roles, with its list open or not. */
interface Search {
  editor: Editor
  roles: boolean
  show: boolean
}

export function reaches(entries: Entry[], from: string, target: string): boolean {
  const seen = new Set([target])
  while (from) {
    if (seen.has(from)) return true
    seen.add(from)
    from = entries.find((item) => item.name === from)?.source || ""
  }
  return false
}

export function createRoleEditor(ctx: WindowContext, redraw: () => void) {
  const tr = (key: string) => ctx.GetService("I18n").T(key)
  let draft: Draft | undefined
  let busy = false,
    feedback = "",
    failed = false
  const newName = ctx.CreateEditor("")
  const searches = new Map<string, Search>()
  let activeSearch = ""
  const catalog = new Map<string, string[]>()
  function fail(key: string) {
    failed = true
    feedback = tr(key)
    redraw()
  }

  const server = ctx.GetService("Server")
  const agentFields = new Map<Entry, Editor>()
  let renaming: Entry | undefined
  const renameField = ctx.CreateEditor("")
  let started = false
  async function request(save: boolean) {
    if (busy || (save && !draft)) return
    busy = true
    feedback = ""
    failed = false
    redraw()
    let written = false
    try {
      if (save && draft) {
        const entries = draft.entries
        if (entries.some((e) => !e.source && !e.models?.length)) return fail("editor.empty")
        if (entries.some((e) => e.source && reaches(entries, e.source, e.name))) return fail("editor.cycle")
      }
      const result = await ctx.GetService("Process").RunAsync({
        program: "opencode-roles-config",
        args: [save ? "save" : "read"],
        timeout: 10,
        ...(save ? { stdin: JSON.stringify(draft) } : {}),
      })
      const data: Draft & { error?: string } = JSON.parse(result.stdout)
      if (!result.ok || !Array.isArray(data.entries)) return fail("editor." + (data.error || "config"))
      written = save
      if (!save) {
        catalog.clear()
        try {
          const response = await server.RequestAsync("GET", "/api/model", undefined, { server: "local" })
          const models: CatalogModel[] | undefined = response.json?.data ?? response.json
          if (response.ok && Array.isArray(models))
            for (const m of models) {
              if (m.type !== "chat" || !m.providerID || !m.modelID) continue
              catalog.set(
                m.providerID + "/" + m.modelID,
                (m.variants || []).map((v) => v.id),
              )
            }
        } catch {
          /* Manual model IDs still work without the catalog. */
        }
      }
      const chain = (entry: Entry): string[] => {
        while (entry.source) {
          const name = entry.source
          const target = data.entries.find((item) => item.name === name)
          if (!target) throw Error("source")
          entry = target
        }
        return entry.models || []
      }
      let snapshot = await rpc(server, "overview", {})
      const matches = () =>
        snapshot.roles.length === data.entries.length &&
        data.entries.every((e) =>
          snapshot.roles.some(
            (r) => r.name === e.name && JSON.stringify(r.fallback) === JSON.stringify(chain(e)),
          ),
        )
      if (save)
        for (const ms of [150, 350, 750, 1500]) {
          if (matches()) break
          await new Promise((resolve) => setTimeout(() => resolve(undefined), ms))
          snapshot = await rpc(server, "overview", {})
        }
      if (!matches()) return fail(save ? "editor.partial" : "editor.conflict")
      draft = data
      agentFields.clear()
      renaming = undefined
      searches.clear()
      newName.SetText("")
      if (save) feedback = tr("editor.saved")
    } catch {
      fail(written ? "editor.partial" : "editor.config")
    } finally {
      busy = false
      redraw()
    }
  }
  function agentField(entry: Entry): Editor {
    let editor = agentFields.get(entry)
    if (!editor) {
      editor = ctx.CreateEditor("")
      agentFields.set(entry, editor)
    }
    return editor
  }
  function searchField(entry: Entry): Search {
    const name = entry.name
    const known = searches.get(name)
    if (known) return known
    const search: Search = { editor: ctx.CreateEditor(""), roles: !!entry.source, show: false }
    const open = () => {
      activeSearch = name
      search.show = true
      redraw()
    }
    search.editor.Changed.Connect(open)
    search.editor.FocusChanged.Connect((focused) => {
      if (focused) open()
    })
    searches.set(name, search)
    return search
  }
  function render(view: View): UiNode {
    const button = (text: string, fn: () => void, props: Partial<UiButtonProps> = {}) => (
      <button
        text={text}
        size="small"
        {...props}
        disabled={busy || props.disabled}
        onPress={view.Handler(() => {
          if (!busy) {
            feedback = ""
            fn()
            redraw()
          }
        })}
      />
    )
    /** A line of the list under the search field. */
    const option = (text: string, fn: () => void, help?: string) => (
      <row
        key={"option:" + text}
        role="button"
        label={text}
        help={help}
        w="full"
        px={8}
        py={4}
        radius={5}
        hover="surface-hover"
        press="surface-press"
        focusable={!busy}
        disabled={busy}
        onPress={view.Handler(() => {
          if (busy) return
          feedback = ""
          fn()
          redraw()
        })}
      >
        <text grow={1} minW={0} shrink wrap size={13} weight="medium">
          {text}
        </text>
      </row>
    )
    if (!started) {
      started = true
      void Promise.resolve().then(() => request(false))
    }
    const current = draft
    const entries = current?.entries || []
    const roleOrderGroup = "roles-order"
    const group = "roles-models"
    function create() {
      const name = newName.Text().trim()
      if (
        !/^[\p{L}\p{N}_.-]{1,80}$/u.test(name) ||
        ["off", "__proto__", "constructor", "prototype"].includes(name) ||
        entries.some((e) => e.name === name)
      )
        return fail("editor.name")
      entries.unshift({ name, models: [] })
      newName.SetText("")
    }
    function card(entry: Entry, index: number) {
      const name = entry.name
      const bindings = current?.agentRoles || {}
      const agents = Object.keys(bindings).filter((agent) => bindings[agent] === name)
      const agentEditor = agentField(entry)
      const search = searchField(entry)
      const query = search.editor.Text().trim()
      const lower = query.toLowerCase()
      const values = entry.models || []
      const names = search.roles
        ? entries.filter((e) => !reaches(entries, e.name, name) && e.name !== entry.source).map((e) => e.name)
        : Array.from(catalog.keys()).filter((id) => !values.includes(id))
      const matches = names.filter((id) => id.toLowerCase().includes(lower))
      const custom =
        !search.roles &&
        /^[^/\s:#]+\/[^/\s:#][^\s:#]*$/.test(query) &&
        !catalog.has(query) &&
        !values.includes(query)
      const candidate =
        matches.includes(query) || custom ? query : matches.length === 1 ? matches[0] : undefined
      const found = [...(custom ? [query] : []), ...matches.slice(0, 7)]
      function add() {
        if (!candidate) return
        if (search.roles) {
          if (reaches(entries, candidate, name) || !entries.some((e) => e.name === candidate))
            return fail("editor.cycle")
          delete entry.models
          entry.source = candidate
        } else {
          delete entry.source
          entry.models = [...values, candidate]
          if (custom) catalog.set(candidate, [])
        }
        search.editor.SetText("")
        search.show = false
      }
      return (
        <col key={name} w="full" gap={6} pad={10} fill="surface-1" radius={10} border="border-weak">
          <row align="center" gap={5}>
            <dragItem data={String(index)} group={roleOrderGroup} label={name} disabled={busy}>
              <text cursor="grab" size={17} px={5} help={tr("editor.move")}>
                =
              </text>
            </dragItem>
            {renaming === entry ? (
              <row grow={1} gap={4}>
                <field editor={renameField} label={tr("editor.rename")} grow={1} minW={0} disabled={busy} />
                {button(
                  "✓",
                  () => {
                    const next = renameField.Text().trim()
                    if (next === name) {
                      renaming = undefined
                      return
                    }
                    if (
                      !/^[\p{L}\p{N}_.-]{1,80}$/u.test(next) ||
                      ["off", "__proto__", "constructor", "prototype"].includes(next) ||
                      entries.some((e) => e.name === next)
                    )
                      return fail("editor.name")
                    for (const other of entries) if (other.source === name) other.source = next
                    for (const agent of agents) bindings[agent] = next
                    searches.delete(name)
                    entry.name = next
                    renaming = undefined
                  },
                  { label: tr("editor.rename") },
                )}
                {button(
                  "×",
                  () => {
                    renaming = undefined
                  },
                  { label: tr("cancel") },
                )}
              </row>
            ) : (
              <row
                grow={1}
                role="button"
                focusable
                help={tr("editor.rename")}
                onPress={view.Handler(() => {
                  if (busy) return
                  renameField.SetText(name)
                  renaming = entry
                  redraw()
                })}
              >
                <text role="heading" weight="semibold" size={15} grow={1} wrap>
                  {name}
                </text>
              </row>
            )}
            {button(
              "×",
              () => {
                if (agents.length || entries.some((e) => e.source === name)) return fail("editor.inUse")
                entries.splice(entries.indexOf(entry), 1)
                searches.delete(name)
              },
              { label: tr("editor.remove"), variant: "ghost", help: tr("editor.remove") },
            )}
          </row>
          {!!entry.source && (
            <row align="center" gap={6}>
              <text grow={1} wrap>
                {"↳ " + entry.source}
              </text>
              {button(
                "×",
                () => {
                  delete entry.source
                  entry.models = []
                  search.roles = false
                },
                { label: tr("editor.unlink") },
              )}
            </row>
          )}
          {values.map((value, i) => {
            const [base, effort = ""] = value.split(":")
            const variants = catalog.get(base.replace(/^openai-codex\//, "openai/"))
            const choices = Array.from(
              new Set([
                "",
                ...(variants?.length ? variants : ["low", "medium", "high", "xhigh", "max", "persistent"]),
                effort,
              ]),
            )
            const anchorKey = "effort:" + JSON.stringify([name, value])
            const effortLabel = "Effort · " + base
            async function chooseEffort() {
              if (busy) return
              const selected = await ctx.GetService("Menu").OpenAsync({
                anchorKey,
                label: effortLabel,
                side: "bottom",
                align: "start",
                minWidth: 116,
                items: choices.map((v) => ({
                  id: "effort:" + v,
                  title: v || "Effort",
                  checked: v === effort,
                })),
              })
              const choice = choices.find((v) => "effort:" + v === selected)
              if (
                choice === undefined ||
                busy ||
                draft !== current ||
                !entries.includes(entry) ||
                entry.models !== values ||
                values[i] !== value
              )
                return
              const next = base + (choice ? ":" + choice : "")
              if (values.some((v, j) => v === next && i !== j)) return fail("editor.model")
              values[i] = next
              redraw()
            }
            return (
              <dropZone
                key={group + name + i}
                group={group}
                onDrop={view.Handler((event) => {
                  const [sourceName, fromText] = String(event.data).split(":")
                  const source = entries.find((item) => item.name === sourceName),
                    from = Number(fromText)
                  if (
                    busy ||
                    event.group !== group ||
                    !source ||
                    !Number.isInteger(from) ||
                    from < 0 ||
                    from >= (source.models || []).length
                  )
                    return
                  if (source === entry && from === i) return
                  const sourceValues = source.models || [],
                    [moved] = sourceValues.splice(from, 1)
                  if (!entry.models) {
                    entry.models = []
                    delete entry.source
                  }
                  const targetValues = entry.models
                  const after =
                    event.placement === "after" ||
                    (event.placement === "inside" && source === entry && from < i)
                  const targetIndex =
                    source === entry ? i - Number(from < i) + Number(after) : i + Number(after)
                  targetValues.splice(Math.max(0, targetIndex), 0, moved)
                  redraw()
                })}
              >
                <row w="full" align="center" gap={6}>
                  <dragItem data={name + ":" + i} group={group} label={base} disabled={busy}>
                    <text cursor="grab" size={17} px={5} help={tr("editor.move")}>
                      =
                    </text>
                  </dragItem>
                  <text grow={1} minW={0} shrink wrap size={12}>
                    {base}
                  </text>
                  <row
                    key={anchorKey}
                    role="button"
                    label={effortLabel}
                    w={116}
                    h={24}
                    pl={10}
                    pr={6}
                    gap={4}
                    align="center"
                    shrink={false}
                    radius={6}
                    fill="surface-2"
                    border="border-base"
                    hover="surface-hover"
                    press="surface-press"
                    focusable={!busy}
                    disabled={busy}
                    opacity={busy ? 0.5 : 1}
                    menuTrigger
                    onPress={view.Handler(chooseEffort)}
                  >
                    <text grow={1} minW={0} shrink truncate weight="medium" size={13}>
                      {effort || "Effort"}
                    </text>
                    <icon size={14} shrink={false} color="icon-weak">
                      chevron-down
                    </icon>
                  </row>
                  {button("×", () => values.splice(i, 1), {
                    label: tr("editor.removeItem"),
                    variant: "ghost",
                  })}
                </row>
              </dropZone>
            )
          })}
          <row w="full" align="center" gap={6}>
            <field
              editor={search.editor}
              grow={1}
              minW={0}
              disabled={busy}
              icon="magnifying-glass"
              label={tr("editor.search") + " · " + name}
              placeholder={tr(search.roles ? "editor.findRole" : "editor.findModel")}
              clearable
            />
            {button(tr("editor.add"), add, {
              disabled: !candidate || !query,
              help: !!entry.source !== search.roles ? tr("editor.replace") : undefined,
            })}
          </row>
          {activeSearch === name && search.show && (
            <col w="full" pad={4} gap={1} radius={8} fill="surface-2" border="border-base">
              {option(tr(search.roles ? "editor.toModels" : "editor.toRoles"), () => {
                activeSearch = name
                search.roles = !search.roles
                search.editor.SetText("")
                search.show = true
                search.editor.Focus()
              })}
              {found.length > 0 && <row w="full" h={1} my={3} fill="border-weak" />}
              {!!query && !!entry.source !== search.roles && (
                <text color="status-warning" size={12} px={8} py={2} wrap>
                  {tr("editor.replace")}
                </text>
              )}
              {found.map((id) =>
                option(
                  (!search.roles && !catalog.has(id) ? tr("editor.newModel") + " " : "") + id,
                  () => {
                    search.editor.SetText(id)
                    search.show = false
                  },
                  id,
                ),
              )}
            </col>
          )}
          <col w="full" gap={4}>
            <text color="text-muted" size={13}>
              {tr("roleAgents") + " · " + agents.length}
            </text>
            {agents.map((agent, agentIndex) => (
              <dropZone
                key={"agent-drop:" + name + ":" + agent}
                group={"agents-" + name}
                onDrop={view.Handler((event) => {
                  const from = Number(event.data)
                  if (
                    busy ||
                    event.group !== "agents-" + name ||
                    !Number.isInteger(from) ||
                    from < 0 ||
                    from >= agents.length ||
                    from === agentIndex
                  )
                    return
                  const ordered = [...agents]
                  const [moved] = ordered.splice(from, 1)
                  const after =
                    event.placement === "after" || (event.placement === "inside" && from < agentIndex)
                  ordered.splice(agentIndex - Number(from < agentIndex) + Number(after), 0, moved)
                  for (const key of Object.keys(bindings)) if (bindings[key] === name) delete bindings[key]
                  for (const key of ordered) bindings[key] = name
                  redraw()
                })}
              >
                <row w="full" gap={6} align="center">
                  <dragItem data={String(agentIndex)} group={"agents-" + name} label={agent} disabled={busy}>
                    <text cursor="grab" size={17} px={5} help={tr("editor.move")}>
                      =
                    </text>
                  </dragItem>
                  <text grow={1} wrap minW={0}>
                    {agent}
                  </text>
                  {button(
                    "×",
                    () => {
                      delete bindings[agent]
                    },
                    { label: tr("unlink"), variant: "ghost" },
                  )}
                </row>
              </dropZone>
            ))}
            <row w="full" gap={5}>
              <field
                editor={agentEditor}
                grow={1}
                minW={0}
                disabled={busy}
                label={tr("agentName")}
                placeholder={tr("agentName")}
              />
              {button(tr("link"), () => {
                const agent = agentEditor.Text().trim()
                if (!agent || Object.prototype.hasOwnProperty.call(bindings, agent) || agent === "__proto__")
                  return fail("duplicateAgent")
                bindings[agent] = name
                agentEditor.SetText("")
              })}
            </row>
          </col>
        </col>
      )
    }
    return (
      <col w="full" gap={8}>
        {!current && failed && button(tr("editor.retry"), () => void request(false))}
        {!!feedback && (
          <text role={failed ? "alert" : "status"} color={failed ? "status-danger" : "status-success"} wrap>
            {feedback}
          </text>
        )}
        {busy && <text>{tr("loading")}</text>}
        {current && (
          <col gap={8} w="full">
            <row w="full" align="center" gap={6}>
              <field
                editor={newName}
                label={tr("editor.roleName")}
                placeholder={tr("editor.roleName")}
                grow={1}
                minW={0}
                disabled={busy}
              />
              {button(tr("editor.create"), create, { icon: "plus" })}
            </row>
            <row gap={6}>
              {button(tr("editor.save"), () => void request(true), {
                variant: "primary",
                disabled: !!renaming,
              })}
              {button(tr("editor.discard"), () => void request(false))}
            </row>
            <col gap={8} w="full" grow={1} minH={0}>
              {entries.map((entry, index) => (
                <dropZone
                  key={"role-drop:" + entry.name}
                  group={roleOrderGroup}
                  onDrop={view.Handler((event) => {
                    const from = Number(event.data)
                    if (
                      busy ||
                      event.group !== roleOrderGroup ||
                      !Number.isInteger(from) ||
                      from < 0 ||
                      from >= entries.length ||
                      from === index
                    )
                      return
                    const [moved] = entries.splice(from, 1)
                    const after =
                      event.placement === "after" || (event.placement === "inside" && from < index)
                    entries.splice(index - Number(from < index) + Number(after), 0, moved)
                    redraw()
                  })}
                >
                  {card(entry, index)}
                </dropZone>
              ))}
            </col>
          </col>
        )}
      </col>
    )
  }
  return render
}

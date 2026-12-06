import {
  Command,
  createLatest,
  MenuItem,
  Panel,
  type MountedSession,
  type PanelTab,
  Plugin,
  usePlugin,
} from "@opencode/plugin/gui"
import { createEffect, createSignal, createUniqueId, For, onCleanup, Show } from "solid-js"
import { modelOptions, roleOrderAfterDrop } from "../role-settings.js"
import { RoleSettingsRpc } from "../rpc.js"

interface RoleRow {
  name: string
  models: string[]
  fallback: string[]
  overridden: boolean
}

interface CatalogRow {
  providerID: string
  id: string
  name: string
}

interface Overview {
  defaults: boolean
  fallbackEnabled: boolean
  fallbackRevert: "cooldown-expiry" | "never"
  roles: RoleRow[]
  catalog: CatalogRow[]
  session?: { model?: string; role?: string }
  notice?: string
  conflict?: boolean
}

function message(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

const cellStyle = {
  padding: "6px 8px",
  "text-align": "start",
  "vertical-align": "top",
  "border-bottom": "1px solid color-mix(in srgb, currentColor 18%, transparent)",
} as const

function RolesView(props: { session: MountedSession }) {
  const ctx = usePlugin()
  const [revision, setRevision] = createSignal(0)
  const [dragged, setDragged] = createSignal<string>()
  const [dropTarget, setDropTarget] = createSignal<string>()
  const [keyboardHandle, setKeyboardHandle] = createSignal<HTMLButtonElement>()
  const [editing, setEditing] = createSignal<string>()
  const [notice, setNotice] = createSignal<{ error: boolean; conflict?: boolean; text: string }>()
  const [saving, setSaving] = createSignal(false)
  const modelsList = createUniqueId()
  const reorderHint = createUniqueId()
  function requestOptions() {
    const directory = props.session.location?.directory
    return directory ? { location: { directory } } : undefined
  }
  const state = createLatest(
    () => ({
      client: props.session.server.client,
      sessionID: props.session.id,
      directory: props.session.location?.directory,
      revision: revision(),
    }),
    async ({ client, sessionID, directory }, signal) =>
      (await client.rpc(RoleSettingsRpc).overview(
        { sessionID },
        { ...(directory ? { location: { directory } } : {}), signal },
      )) as Overview,
  )
  createEffect(() => {
    const { id, server: { client } } = props.session
    const controller = new AbortController()
    onCleanup(() => controller.abort())
    void (async () => {
      for await (const event of client.event.subscribe({
        types: ["session.model.selected", "rpc.local.opencode-roles.settings.selectionChanged"],
        signal: controller.signal,
      })) {
        if ("sessionID" in event.data && event.data.sessionID === id) setRevision((value) => value + 1)
      }
    })().catch((error) => {
      if (!controller.signal.aborted) setNotice({ error: true, text: `Could not track session model: ${message(error)}` })
    })
  })
  const busy = () => saving() || state.loading || Boolean(state.error)
  const roles = () => state.latest?.roles ?? []
  const roleOrder = () => roles().map(({ name }) => name)
  const catalog = () => {
    const role = roles().find(({ name }) => name === editing())
    return role ? modelOptions(role.models, role.fallback, state.latest?.catalog ?? []) : []
  }
  createEffect(() => {
    const handle = keyboardHandle()
    if (!handle || busy()) return
    setKeyboardHandle(undefined)
    queueMicrotask(() => {
      // Moving a focused row can leave the document body focused.
      if (handle.isConnected && document.activeElement === document.body) handle.focus()
    })
  })

  async function save(action: () => Promise<unknown>, success: (result: Overview) => string) {
    if (busy()) return false
    setSaving(true)
    setNotice(undefined)
    try {
      const result = (await action()) as Overview | { message?: string; data?: { message?: string } }
      if (!("roles" in result)) throw new Error(result.data?.message ?? result.message ?? "Could not save role settings.")
      setNotice({ error: false, conflict: result.conflict, text: success(result) })
      return true
    } catch (error) {
      setNotice({ error: true, text: message(error) })
      return false
    } finally {
      setRevision((value) => value + 1)
      setSaving(false)
    }
  }

  function reorder(moved: string, target: string, handle?: HTMLButtonElement) {
    const order = roleOrderAfterDrop(roleOrder(), moved, target)
    if (busy() || !order) return
    void save(
      () => props.session.server.client.rpc(RoleSettingsRpc).reorder({ order, sessionID: props.session.id }, requestOptions()),
      (result) => result.notice ?? "Saved role order.",
    )
    if (handle) setKeyboardHandle(handle)
  }

  function finishDrag() {
    setDragged(undefined)
    setDropTarget(undefined)
  }

  function remove(role: RoleRow, model: string) {
    if (role.models.length <= 1) {
      setNotice({ error: true, text: "A role needs at least one model." })
      return
    }
    updateModels(role, role.models.filter((entry) => entry !== model))
  }

  function updateModels(role: RoleRow, models: string[]) {
    return save(
      () => props.session.server.client.rpc(RoleSettingsRpc).setModels({
        role: role.name,
        models,
        expectedModels: role.models,
        sessionID: props.session.id,
      }, requestOptions()),
      (result) => result.notice ?? `Saved @${role.name} models.`,
    )
  }

  function choose(role: RoleRow, model?: string) {
    void save(
      () => props.session.server.client.rpc(RoleSettingsRpc).select({
        sessionID: props.session.id,
        role: role.name,
        ...(model ? { model } : {}),
      }, requestOptions()),
      (result) => result.notice ?? `Selected @${role.name}.`,
    )
  }

  return (
    <section style={{ padding: "16px", overflow: "auto", height: "100%" }}>
      <h2>Roles</h2>
      <Show when={state.latest?.session}>
        {(session) => (
          <p style={{ "margin-block": "8px" }}>
            Current session: <code>{session().model ?? "model not selected"}</code>
            {session().role ? ` - role @${session().role}` : " - manual model"}
          </p>
        )}
      </Show>
      <Show when={notice()}>
        {(value) => (
          <p role={value().error || value().conflict ? "alert" : "status"} style={{ "margin-block": "8px" }}>
            {value().text}
          </p>
        )}
      </Show>
      <Show when={state.error}>
        <p role="alert">Could not load role settings. Try reopening the panel.</p>
      </Show>
      <Show when={state.latest} fallback={<ctx.ui.Loader size="normal" />}>
        <Show when={!state.latest?.defaults}>
          <p style={{ "margin-block": "8px" }}>These settings override the configured roles and survive a restart.</p>
        </Show>
        <section aria-label="Fallback" style={{ display: "grid", gap: "8px", "margin-block": "8px" }}>
          <label style={{ display: "flex", gap: "8px", "align-items": "center" }}>
            <input
              type="checkbox"
              checked={state.latest?.fallbackEnabled ?? false}
              disabled={busy()}
              onChange={(event) => {
                const enabled = event.currentTarget.checked
                const revert = state.latest?.fallbackRevert ?? "cooldown-expiry"
                void save(
                  () => props.session.server.client.rpc(RoleSettingsRpc).setFallback(
                    { sessionID: props.session.id, enabled, revert },
                    requestOptions(),
                  ),
                  () => "Saved fallback settings.",
                )
              }}
            />
            Switch to the next model after a provider error
          </label>
          <label style={{ display: "flex", gap: "8px", "align-items": "center", "flex-wrap": "wrap" }}>
            Return to the original model
            <select
              aria-label="When to return to the original model"
              value={state.latest?.fallbackRevert ?? "cooldown-expiry"}
              disabled={busy() || !state.latest?.fallbackEnabled}
              onChange={(event) => {
                const revert = event.currentTarget.value === "never" ? "never" : "cooldown-expiry"
                void save(
                  () => props.session.server.client.rpc(RoleSettingsRpc).setFallback(
                    { sessionID: props.session.id, enabled: true, revert },
                    requestOptions(),
                  ),
                  () => "Saved fallback settings.",
                )
              }}
            >
              <option value="cooldown-expiry">When the provider limit resets</option>
              <option value="never">Keep the fallback model</option>
            </select>
          </label>
          <p style={{ margin: "0" }}>
            After a quota error the fallback model stays until the provider reset, for at most 8 days.
          </p>
        </section>
        <p style={{ "margin-block": "8px" }}>
          Availability controls /role and the selection actions. The fallback chain below stays the configured chain.
        </p>
        <p id={reorderHint} style={{ "margin-block": "8px" }}>
          Drag by the handle or use ↑ and ↓ on a focused handle to reorder roles.
        </p>
        <div style={{ "overflow-x": "auto" }}>
          <table aria-label="Roles" style={{ width: "100%", "min-width": "26rem", "border-collapse": "collapse" }}>
            <thead>
              <tr>
                <th scope="col" style={cellStyle}>Order</th>
                <th scope="col" style={cellStyle}>Role</th>
                <th scope="col" style={{ ...cellStyle, width: "100%" }}>Available models</th>
                <th scope="col" style={cellStyle}>Actions</th>
              </tr>
            </thead>
            <tbody>
              <For each={roleOrder()}>
                {(name, index) => {
                  const [modelInput, setModelInput] = createSignal("")
                  return (
                    <Show when={roles().find((role) => role.name === name)}>
                      {(role) => (
                        <tr
                          style={{
                            background: dropTarget() === name
                              ? "color-mix(in srgb, currentColor 12%, transparent)"
                              : "transparent",
                          }}
                          onDragOver={(event) => {
                            if (busy() || !dragged() || dragged() === name || !event.dataTransfer) return
                            event.preventDefault()
                            event.dataTransfer.dropEffect = "move"
                            setDropTarget(name)
                          }}
                          onDragLeave={(event) => {
                            if (dropTarget() === name && !event.currentTarget.contains(event.relatedTarget as Node | null)) {
                              setDropTarget(undefined)
                            }
                          }}
                          onDrop={(event) => {
                            const moved = dragged()
                            if (!moved) return
                            event.preventDefault()
                            finishDrag()
                            if (!busy()) reorder(moved, name)
                          }}
                        >
                          <td style={cellStyle}>
                            <button
                              type="button"
                              aria-label={`Reorder @${name}`}
                              aria-describedby={reorderHint}
                              aria-disabled={busy()}
                              draggable={!busy() && roleOrder().length > 1}
                              disabled={roleOrder().length < 2}
                              style={{ cursor: "grab", padding: "4px 8px", "font-size": "1rem" }}
                              onDragStart={(event) => {
                                if (!event.dataTransfer) return
                                event.dataTransfer.setData("text/plain", `@${name}`)
                                event.dataTransfer.effectAllowed = "move"
                                setDragged(name)
                              }}
                              onDragEnd={finishDrag}
                              onKeyDown={(event) => {
                                if (busy() || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return
                                event.preventDefault()
                                const target = roleOrder()[index() + (event.key === "ArrowUp" ? -1 : 1)]
                                if (target) reorder(name, target, event.currentTarget)
                              }}
                            >
                              <span aria-hidden="true">☷</span>
                            </button>
                          </td>
                          <th scope="row" style={cellStyle}>@{name}</th>
                          <td style={cellStyle}>
                            <div style={{ display: "flex", "flex-wrap": "wrap", gap: "4px 8px" }}>
                              <For each={role().models}>
                                {(model) => (
                                  <div style={{ display: "flex", gap: "2px", "align-items": "center" }}>
                                    <ctx.ui.Button
                                      size="small"
                                      variant="ghost"
                                      aria-label={`Use ${model} for @${name}`}
                                      disabled={busy()}
                                      onClick={() => choose(role(), model)}
                                    >
                                      <code style={{ "overflow-wrap": "anywhere", "white-space": "normal" }}>
                                        {model.endsWith("#") ? model.slice(0, -1) : model}
                                      </code>
                                    </ctx.ui.Button>
                                    <ctx.ui.Button
                                      size="small"
                                      variant="danger"
                                      aria-label={`Remove ${model} from @${name}`}
                                      disabled={busy() || role().models.length <= 1}
                                      onClick={() => remove(role(), model)}
                                    >
                                      ×
                                    </ctx.ui.Button>
                                  </div>
                                )}
                              </For>
                            </div>
                            <form
                              style={{ display: "flex", gap: "6px", "align-items": "center", "margin-block-start": "6px" }}
                              onSubmit={async (event) => {
                                event.preventDefault()
                                const value = modelInput().trim()
                                if (value && await updateModels(role(), [...role().models, value])) setModelInput("")
                              }}
                            >
                              <input
                                type="text"
                                aria-label={`Add model to @${name}`}
                                placeholder="provider/model[:variant]"
                                list={modelsList}
                                value={modelInput()}
                                readOnly={busy()}
                                autocomplete="off"
                                spellcheck={false}
                                style={{
                                  flex: "1",
                                  "min-width": "0",
                                  "max-width": "24rem",
                                  "font-family": "monospace",
                                  padding: "4px 6px",
                                  color: "inherit",
                                  background: "transparent",
                                  border: "1px solid color-mix(in srgb, currentColor 30%, transparent)",
                                  "border-radius": "4px",
                                }}
                                onFocus={() => setEditing(name)}
                                onInput={(event) => setModelInput(event.currentTarget.value)}
                              />
                              <ctx.ui.Button size="small" type="submit" disabled={busy() || !modelInput().trim()}>
                                Add
                              </ctx.ui.Button>
                            </form>
                            <p style={{ "margin-block": "6px 0" }}>
                              Fallback chain: <code style={{ "overflow-wrap": "anywhere" }}>{role().fallback.join(", ")}</code>
                            </p>
                          </td>
                          <td style={cellStyle}>
                            <ctx.ui.Button
                              size="small"
                              aria-label={`Use @${name}`}
                              disabled={busy() || role().models.length === 0}
                              onClick={() => choose(role())}
                            >
                              Use
                            </ctx.ui.Button>
                          </td>
                        </tr>
                      )}
                    </Show>
                  )
                }}
              </For>
            </tbody>
          </table>
        </div>
        <datalist id={modelsList}>
          <For each={catalog()}>{(model) => <option value={model.value} label={model.label} />}</For>
        </datalist>
        <div style={{ "margin-block-start": "16px" }}>
          <ctx.ui.Button
            variant="neutral"
            disabled={busy() || state.latest?.defaults}
            onClick={() =>
              void save(
                () => props.session.server.client.rpc(RoleSettingsRpc).reset({ sessionID: props.session.id }, requestOptions()),
                (result) => result.notice ?? "Reset to configured role defaults.",
              )
            }
          >
            Reset to defaults
          </ctx.ui.Button>
        </div>
      </Show>
    </section>
  )
}

export default Plugin.define({
  icons: {
    roles: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round">
      <rect x="3" y="5" width="18" height="14" rx="2"/>
      <circle cx="9" cy="10" r="2"/>
      <path d="M6 16a3 3 0 0 1 6 0m3-6h3m-3 4h3"/>
    </svg>`,
  },
  setup(ctx) {
    const tab: PanelTab = {
      id: "roles",
      title: "Roles",
      closable: "hover",
      label: () => (
        <span style={{ display: "inline-flex", "align-items": "center", gap: "6px" }}>
          <span aria-hidden="true" style={{ display: "inline-flex" }}>
            <ctx.ui.Icon name={ctx.icons.roles} size="small" />
          </span>
          {tab.title}
        </span>
      ),
    }
    const open = () => {
      const session = ctx.sessions.current()
      if (session) ctx.layout.open(`${ctx.id}:${tab.id}`, session, { tab: "select" })
    }

    ctx.add(Panel, {
      id: tab.id,
      region: "side",
      mobile: {
        title: tab.title,
        order: 46,
        kind: "menu",
      },
      list: ({ open }) => (open.includes(tab.id) ? [tab] : []),
      render: (props) => <RolesView session={props.session} />,
    })
    ctx.add(MenuItem, (): MenuItem => {
      const session = ctx.sessions.current()
      return {
        id: "open",
        menu: "session.panel",
        title: tab.title,
        icon: ctx.icons.roles,
        opened: !!session && ctx.layout.state(`${ctx.id}:${tab.id}`, session) !== "closed",
        run: open,
      }
    })
    ctx.add(
      Command,
      (): Command => ({
        id: "open",
        title: "Open Role Settings",
        slash: { name: "roles" },
        enabled: !!ctx.sessions.current(),
        run: open,
      }),
    )
  },
})

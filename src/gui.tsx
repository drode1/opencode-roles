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
import { createEffect, createSignal, For, onCleanup, Show } from "solid-js"
import { modelOptions } from "../role-settings.js"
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

function RolesView(props: { session: MountedSession }) {
  const ctx = usePlugin()
  const [revision, setRevision] = createSignal(0)
  const [selected, setSelected] = createSignal<string>()
  const [notice, setNotice] = createSignal<{ error: boolean; conflict?: boolean; text: string }>()
  const [saving, setSaving] = createSignal(false)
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
        if (event.data.sessionID === id) setRevision((value) => value + 1)
      }
    })().catch((error) => {
      if (!controller.signal.aborted) setNotice({ error: true, text: `Could not track session model: ${message(error)}` })
    })
  })
  const busy = () => saving() || state.loading || Boolean(state.error)
  const roles = () => state.latest?.roles ?? []
  const active = () => roles().find(({ name }) => name === selected()) ?? roles()[0]
  const catalog = () => {
    const role = active()
    return role ? modelOptions(role.models, role.fallback, state.latest?.catalog ?? []) : []
  }

  async function save(action: () => Promise<unknown>, success: (result: Overview) => string) {
    if (busy()) return
    setSaving(true)
    setNotice(undefined)
    try {
      const result = (await action()) as Overview
      setNotice({ error: false, conflict: result.conflict, text: success(result) })
    } catch (error) {
      setNotice({ error: true, text: message(error) })
    } finally {
      setRevision((value) => value + 1)
      setSaving(false)
    }
  }

  function reorder(index: number, offset: number) {
    const order = roles().map(({ name }) => name)
    const target = index + offset
    if (target < 0 || target >= order.length) return
    ;[order[index], order[target]] = [order[target], order[index]]
    void save(
      () => props.session.server.client.rpc(RoleSettingsRpc).reorder({ order, sessionID: props.session.id }, requestOptions()),
      (result) => result.notice ?? "Saved role order.",
    )
  }

  function remove(role: RoleRow, model: string) {
    if (role.models.length <= 1) {
      setNotice({ error: true, text: "A role needs at least one model." })
      return
    }
    updateModels(role, role.models.filter((entry) => entry !== model))
  }

  function updateModels(role: RoleRow, models: string[]) {
    void save(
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
        <p style={{ "margin-block": "8px" }}>
          Availability controls /role and the selection actions. Fallback and automatic agent roles keep the configured chain.
        </p>
        <h3>Order</h3>
        <div style={{ display: "flex", "flex-direction": "column", gap: "4px" }}>
          <For each={roles()}>
            {(role, index) => (
              <div style={{ display: "flex", gap: "4px", "align-items": "center", "flex-wrap": "wrap" }}>
                <ctx.ui.Button
                  variant={active()?.name === role.name ? "contrast" : "ghost"}
                  aria-pressed={active()?.name === role.name}
                  onClick={() => setSelected(role.name)}
                >
                  @{role.name} - {role.models.length} available
                </ctx.ui.Button>
                <ctx.ui.Button
                  size="small"
                  disabled={busy() || index() === 0}
                  onClick={() => reorder(index(), -1)}
                >
                  Up
                </ctx.ui.Button>
                <ctx.ui.Button
                  size="small"
                  disabled={busy() || index() === roles().length - 1}
                  onClick={() => reorder(index(), 1)}
                >
                  Down
                </ctx.ui.Button>
                <ctx.ui.Button
                  size="small"
                  disabled={busy() || role.models.length === 0}
                  onClick={() => {
                    setSelected(role.name)
                    choose(role)
                  }}
                >
                  Use
                </ctx.ui.Button>
              </div>
            )}
          </For>
        </div>
        <Show when={active()}>
          {(role) => (
            <>
              <h3 style={{ "margin-block-start": "16px" }}>@{role().name} available models</h3>
              <div style={{ display: "flex", "flex-direction": "column", gap: "4px" }}>
                <For each={role().models}>
                  {(model) => (
                    <div style={{ display: "flex", gap: "8px", "align-items": "center" }}>
                      <code>{model.endsWith("#") ? model.slice(0, -1) : model}</code>
                      <ctx.ui.Button
                        size="small"
                        variant="danger"
                        disabled={busy() || role().models.length <= 1}
                        onClick={() => remove(role(), model)}
                      >
                        Remove
                      </ctx.ui.Button>
                    </div>
                  )}
                </For>
              </div>
              <div style={{ "margin-block-start": "12px" }}>
                <ctx.ui.Select
                  label={`Add model to @${role().name}`}
                  placeholder="Add model from catalog"
                  value={undefined}
                  disabled={busy() || catalog().length === 0}
                  options={catalog()}
                  onChange={(value) => updateModels(role(), [...role().models, value])}
                />
              </div>
              <Show when={role().fallback.length}>
                <p style={{ "margin-block": "8px" }}>
                  Configured fallback, unchanged: <code>{role().fallback.join(", ")}</code>
                </p>
              </Show>
              <h3 style={{ "margin-block-start": "16px" }}>Select in this session</h3>
              <ctx.ui.Select
                label={`Select model for @${role().name}`}
                placeholder="Select available model"
                value={undefined}
                disabled={busy() || role().models.length === 0}
                options={role().models.map((model) => ({ value: model, label: model.endsWith("#") ? model.slice(0, -1) : model }))}
                onChange={(value) => choose(role(), value)}
              />
            </>
          )}
        </Show>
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
  setup(ctx) {
    const tab: PanelTab = {
      id: "roles",
      title: "Roles",
      closable: "hover",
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
        title: "Roles",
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

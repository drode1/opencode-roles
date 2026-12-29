import { expect, mock, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import plugin from "../dist/server.mjs"

mock.module("@opencode/plugin/rpc", () => ({ Rpc: { define: (definition: unknown) => definition } }))

function channel<T>() {
  const items: T[] = []
  let wake: (() => void) | undefined
  return {
    push(item: T) {
      items.push(item)
      wake?.()
    },
    async *[Symbol.asyncIterator]() {
      while (true) {
        while (items.length) yield items.shift()!
        const next = Promise.withResolvers<void>()
        wake = next.resolve
        await next.promise
      }
    },
  }
}

test("Markdown model alias binds the agent role before unavailable-model fallback", async () => {
  const root = await mkdtemp(join(tmpdir(), "opencode-roles-agent-fallback-"))
  const agentName = `markdown-alias-${Date.now()}`
  const primary = { providerID: "anthropic", id: "claude-primary", variant: "low" }
  const backup = { providerID: "cursor", id: "composer-backup", variant: "standard" }
  const agentState: { model?: typeof primary } = {}
  const session = {
    agent: agentName,
    model: primary,
    outcome: "failed",
    location: { directory: root },
    time: { busy: 1, idle: 2 },
  }
  const values = new Map<string, unknown>()
  const events = channel<unknown>()
  const changed = Promise.withResolvers<void>()
  const sessionID = "ses_markdown_alias"
  try {
    await mkdir(join(root, ".agents"), { recursive: true })
    await writeFile(join(root, ".agents", "markdown-alias.md"), [
      "---",
      `name: ${agentName}`,
      "model: \"@slow\"",
      "---",
      "# Markdown alias",
      "",
    ].join("\n"))

    const dispose = await plugin.setup({
      options: { roles: { slow: [`${primary.providerID}/${primary.id}:${primary.variant}`, `${backup.providerID}/${backup.id}:${backup.variant}`] } },
      location: { directory: root },
      agent: {
        get: async () => ({ data: agentState }),
        transform: async (callback) => callback({ get: () => agentState }),
      },
      model: {
        list: async () => ({ data: [
          { ...primary, enabled: true, status: "active", variants: [{ id: primary.variant }] },
          { ...backup, enabled: true, status: "active", variants: [{ id: backup.variant }] },
        ] }),
      },
      event: { subscribe: () => events },
      rpc: { register: async () => ({ events: { emit: async () => {} } }) },
      storage: {
        get: async (key: string) => values.get(key),
        set: async (key: string, value: unknown) => {
          values.set(key, value)
          if (key === sessionID && (value as { model?: string }).model === `${backup.providerID}/${backup.id}#${backup.variant}`) changed.resolve()
        },
        remove: async (key: string) => { values.delete(key) },
        scan: async () => ({ entries: [] }),
      },
      session: {
        get: async () => structuredClone(session),
        switchModel: async ({ model }: { model: typeof backup }) => {
          session.model = model
        },
        hook: async () => {},
      },
      command: { transform: async () => {} },
    })

    expect(agentState.model).toEqual(primary)

    events.push({
      type: "session.execution.failed",
      created: Date.now(),
      data: {
        sessionID,
        error: { type: "provider.no-route", message: `Model unavailable: ${primary.providerID}/${primary.id}` },
      },
    })
    await changed.promise
    dispose()

    expect(session.model).toEqual(backup)
    expect(values.get("ses_markdown_alias")).toMatchObject({
      role: "slow",
      agent: agentName,
      model: `${backup.providerID}/${backup.id}#${backup.variant}`,
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

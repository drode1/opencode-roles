import { expect, mock, test } from "bun:test"
import plugin from "../dist/server.mjs"

mock.module("@opencode/plugin/rpc", () => ({ Rpc: { define: (definition: unknown) => definition } }))

type Model = { providerID: string; id: string; variant?: string }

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

test("an OpenCode Go limit moves the role session to the next model without a user prompt", async () => {
  const sessionID = "ses_go_limit"
  const directory = "/work"
  const exhausted: Model = { providerID: "opencode-go", id: "deepseek-v4.1-flash", variant: "max" }
  const values = new Map<string, unknown>([[sessionID, {
    role: "slow",
    agent: "swarm-coordinator",
    model: "opencode-go/deepseek-v4.1-flash#max",
  }]])
  const session = { agent: "swarm-coordinator", model: exhausted, outcome: "failed", time: { busy: 1, idle: 2 } }
  const events = channel<unknown>()
  const changed = Promise.withResolvers<void>()

  const dispose = await plugin.setup({
    options: {
      roles: { slow: ["opencode-go/deepseek-v4.1-flash:max", "openai-codex/gpt-6.1-terra:high", "cursor/grok-4.7:high"] },
      agentRoles: { "swarm-coordinator": "slow" },
      fallback: true,
      fallbackRevertPolicy: "cooldown-expiry",
    },
    location: { directory },
    agent: { get: async () => ({ data: {} }) },
    model: {
      list: async () => ({
        data: [
          { providerID: "opencode-go", id: "deepseek-v4.1-flash", enabled: true, status: "active", variants: [{ id: "max" }] },
          { providerID: "openai", id: "gpt-6.1-terra", enabled: true, status: "active", variants: [{ id: "high" }] },
          { providerID: "cursor", id: "grok-4.7", enabled: true, status: "active", variants: [{ id: "high" }] },
        ],
      }),
    },
    event: { subscribe: () => events },
    rpc: { register: async () => ({ events: { emit: async () => { changed.resolve() } } }) },
    storage: {
      get: async (key: string) => values.get(key),
      set: async (key: string, value: unknown) => { values.set(key, value) },
      remove: async (key: string) => { values.delete(key) },
    },
    session: {
      get: async () => structuredClone(session),
      switchModel: async ({ model }: { model: Model }) => { session.model = model },
      // The test never calls the prompt hook: no user prompt follows the failure.
      hook: async () => {},
    },
    command: { transform: async () => {} },
  })

  const failedAt = Date.now()
  events.push({ type: "session.step.started", created: failedAt - 1000, location: { directory }, data: { sessionID, model: exhausted } })
  events.push({
    type: "session.execution.failed",
    created: failedAt,
    data: {
      sessionID,
      error: {
        type: "provider.go-limit",
        response: {
          body: JSON.stringify({
            type: "error",
            status: 429,
            code: "GoUsageLimitError",
            error: { type: "GoUsageLimitError", code: "GoUsageLimitError" },
            headers: { "retry-after": "936756" },
          }),
        },
      },
    },
  })

  await changed.promise
  dispose()

  expect(session.model).toEqual({ providerID: "openai", id: "gpt-6.1-terra", variant: "high" })
  const bound = values.get(sessionID) as { model: string; primary: Model; cooldowns: Record<string, number> }
  expect(bound.model).toBe("openai/gpt-6.1-terra#high")
  expect(bound.primary).toEqual(exhausted)
  // The Go reset is days away: the exhausted model must not come back after the generic 30 minute cooldown.
  expect(bound.cooldowns["opencode-go/deepseek-v4.1-flash"]).toBe(failedAt + 8 * 24 * 60 * 60 * 1000)
})

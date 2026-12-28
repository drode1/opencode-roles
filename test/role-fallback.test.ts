import { expect, mock, setSystemTime, spyOn, test } from "bun:test"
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
      scan: async () => ({ entries: [] }),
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

const haiku = { providerID: "anthropic", id: "claude-haiku-5-5", variant: "low" }
const composer = { providerID: "cursor", id: "composer-2.5", variant: "Standard" }
const flash = { providerID: "opencode", id: "deepseek-v4.1-flash-free", variant: "low" }
const go = { providerID: "opencode-go", id: "deepseek-v4.1-flash", variant: "low" }
const limited = { type: "provider.rate-limit", status: 429, message: "This request would exceed your account's rate limit" }

const implement = [
  { ...flash, variant: "high" }, { ...go, variant: "high" }, { ...haiku, variant: "medium" }, composer,
]

async function retrySession(policy = "cooldown-expiry", fallback = true, role = "light", extra: Record<string, unknown> = {}, root = false) {
  const sessionID = "ses_child"
  const agent = root ? "build" : role === "light" ? "activecollab-mr-agent" : "ai-review-fixer-agent"
  const models = role === "light" ? [haiku, composer, flash, go] : implement
  const session = {
    agent, parentID: root ? undefined : "ses_parent", model: models[0], outcome: "",
    location: { directory: "/work" }, time: { busy: 2, idle: 1 },
  }
  const events = channel<unknown>()
  const disabled: Model[] = []
  let onList: (() => void) | undefined
  const values = new Map()
  const hooks = new Map()
  const switches: Model[] = []
  const broken = new Set<string>()
  let handlers: any
  const dispose = await plugin.setup({
    options: {
      roles: { default: ["other/default"], [role]: models.map(m => `${m.providerID}/${m.id}:${m.variant}`) },
      agentRoles: { [agent]: role }, fallback, fallbackRevertPolicy: policy, ...extra,
    },
    location: { directory: "/work" },
    agent: { get: async () => ({ data: { model: models[0] } }) },
    model: { list: async () => {
      onList?.()
      return { data: models.map(m => ({
        ...m, enabled: !disabled.includes(m), status: "active", variants: [{ id: m.variant }],
      })) }
    } },
    event: { subscribe: () => events },
    rpc: { register: async (_: unknown, registered: unknown) => {
      handlers = registered
      return { events: { emit: async () => {} } }
    } },
    storage: {
      get: async (key: string) => {
        if (broken.delete(key)) throw new Error("storage unavailable")
        return values.get(key)
      },
      set: async (key: string, value: unknown) => { values.set(key, value) },
      remove: async (key: string) => { values.delete(key) },
      scan: async () => ({ entries: [] }),
    },
    session: {
      get: async () => structuredClone(session),
      switchModel: async ({ sessionID: id, model }: { sessionID: string; model: typeof haiku }) => {
        expect(id).toBe(sessionID)
        switches.push(model)
        session.model = model
      },
      hook: async (name: string, fn: unknown) => { hooks.set(name, fn) },
    },
    command: { transform: async () => {} },
  })
  return {
    session, switches, dispose, disabled, state: () => values.get(sessionID),
    onList(fn: () => void) { onList = fn },
    rpc(method: string, input: unknown) { return handlers[method](input, {}) },
    async brokenEvent() {
      broken.add("ses_other")
      events.push({ type: "session.execution.succeeded", created: 1, data: { sessionID: "ses_other" } })
      await new Promise(resolve => setImmediate(resolve))
    },
    async step(created: number) {
      events.push({ type: "session.step.started", created, location: { directory: "/work" }, data: { sessionID, model: session.model } })
      await new Promise(resolve => setImmediate(resolve))
    },
    async succeeded(created: number) {
      session.outcome = "succeeded"
      session.time.idle = 3
      events.push({ type: "session.execution.succeeded", created, data: { sessionID } })
      await new Promise(resolve => setImmediate(resolve))
    },
    async failed(created: number, error: unknown, model?: Model) {
      session.outcome = "failed"
      events.push({ type: "session.execution.failed", created, data: { sessionID, error, model } })
      await new Promise(resolve => setImmediate(resolve))
    },
    async retry(error: unknown, model = session.model) {
      const event = { sessionID, agent, model, error, attempt: 2, decision: { retry: true, delay: 285000 } }
      await hooks.get("retry")(event)
      return event.decision.delay
    },
    async prompt(text = "continue", model?: Model) {
      session.time.idle = 3
      await hooks.get("prompt")({ sessionID, prompt: { text }, metadata: model ? { model: { providerID: model.providerID, modelID: model.id, variant: model.variant } } : {} })
    },
  }
}

function expirePrimary(state: { cooldowns: Record<string, number>; fallbackAt?: number }) {
  state.cooldowns["anthropic/claude-haiku-5-5"] = Date.now() - 1
  state.fallbackAt = 0
}

test("busy subagent with configured primary switches on retry without a prompt or failed event", async () => {
  const ctx = await retrySession()
  const now = Date.now()
  expect(await ctx.retry({ ...limited, retryAfterMs: 285000 })).toBe(0)
  expect(ctx.switches).toEqual([composer])
  expect(ctx.state().primary).toEqual(haiku)
  expect(ctx.state().cooldowns["anthropic/claude-haiku-5-5"]).toBeGreaterThanOrEqual(now + 285000)
  expect(await ctx.retry(limited, haiku)).toBe(285000)
  expect(await ctx.retry({ type: "provider.internal", status: 429 })).toBe(0)
  expect(ctx.state().primary).toEqual(haiku)
  expect(await ctx.retry({ type: "provider.unknown", response: { body: limited.message } })).toBe(0)
  expect(await ctx.retry(limited)).toBe(285000)
  await ctx.prompt()
  expect(ctx.switches).toEqual([composer, flash, go])
  expirePrimary(ctx.state())
  await ctx.prompt()
  expect(ctx.switches).toEqual([composer, flash, go, haiku])
  ctx.dispose()
})

test("body quota and Retry-After override shorter delay; never keeps fallback", async () => {
  const ctx = await retrySession("never")
  const now = Date.now()
  const body = JSON.stringify({ error: { code: "insufficient_quota" }, headers: { "Retry-After": "300" } })
  expect(await ctx.retry({ type: "provider.unknown", response: { body }, retryAfterMs: 100 })).toBe(0)
  expect(ctx.state().cooldowns["anthropic/claude-haiku-5-5"]).toBeGreaterThanOrEqual(now + 300000)
  ctx.state().cooldowns = {}
  await ctx.prompt()
  expect(ctx.switches).toEqual([composer])
  ctx.dispose()
})

test.each([
  ["Cursor API error (code=capacity_limit): Increase limits for faster responses You're out of usage. Switch to Auto or Composer 2.5, or ask your admin to increase your limit to continue.", 30 * 60_000],
  ["Cursor API error (code=capacity_limit): the model is at capacity", 30_000],
] as const)("Cursor's own limit wording switches to the next model: %s", async (message, delay) => {
  const ctx = await retrySession()
  const now = Date.now()
  await ctx.retry({ type: "provider.unknown", message })
  expect(ctx.switches).toEqual([composer])
  expect(ctx.state().cooldowns["anthropic/claude-haiku-5-5"]).toBeGreaterThanOrEqual(now + delay)
  ctx.dispose()
})

test("permanent errors, unrelated retries, manual selection and disabled fallback keep the decision", async () => {
  const ctx = await retrySession()
  for (const error of [
    { type: "provider.auth", status: 429 }, { type: "provider.denied" },
    { type: "provider.model-not-found" }, { type: "provider.invalid-request" },
    { type: "provider.internal", status: 403, message: "rate limit" },
    { type: "provider.internal", status: 503 },
    { type: "provider.unknown", response: { body: "invalid_request_error: rate limit" } },
  ]) expect(await ctx.retry({ ...error, retryAfterMs: 1000 })).toBe(285000)
  ctx.session.model = composer
  expect(await ctx.retry(limited, haiku)).toBe(285000)
  expect(ctx.switches).toEqual([])
  ctx.dispose()
  const disabled = await retrySession("never", false)
  expect(await disabled.retry(limited)).toBe(285000)
  expect(disabled.switches).toEqual([])
  disabled.dispose()
})

test("retry preserves the one-shot restore marker", async () => {
  const ctx = await retrySession()
  ctx.session.model = flash
  await ctx.prompt("@light task")
  expect(await ctx.retry({ type: "provider.rate-limit" })).toBe(0)
  expect(ctx.state().oneShot.previousModel).toEqual(flash)
  await ctx.prompt()
  expect(ctx.session.model).toEqual(flash)
  ctx.dispose()
})

test("manual model change wins over a late retry and keeps fallback for the new model", async () => {
  const ctx = await retrySession()
  await ctx.prompt()
  expect(ctx.state().model).toBe("anthropic/claude-haiku-5-5#low")
  ctx.session.model = composer
  expect(await ctx.retry(limited, haiku)).toBe(285000)
  expect(ctx.state().model).toBe("cursor/composer-2.5#Standard")
  expect(await ctx.retry(limited, composer)).toBe(0)
  expect(ctx.switches).toEqual([haiku, flash])
  expect(ctx.session.model).toEqual(flash)
  ctx.dispose()
})

test("a late failure cannot consume a newer step, including after retry", async () => {
  const ctx = await retrySession()
  await ctx.prompt()
  await ctx.step(10)
  await ctx.retry(limited)
  await ctx.step(30)
  await ctx.failed(20, limited)
  expect(ctx.switches).toEqual([haiku, composer])
  await ctx.failed(35, limited, haiku)
  expect(ctx.switches).toEqual([haiku, composer])
  await ctx.failed(40, limited)
  expect(ctx.switches).toEqual([haiku, composer, flash])
  ctx.dispose()
})

test("a failure from before the current step does not end a one-shot selection", async () => {
  const ctx = await retrySession()
  ctx.session.model = flash
  await ctx.prompt("@light task")
  await ctx.step(30)
  await ctx.failed(20, limited)
  expect(ctx.session.model).toEqual(haiku)
  expect(ctx.state().oneShot.previousModel).toEqual(flash)
  await ctx.failed(40, limited)
  expect(ctx.session.model).toEqual(flash)
  expect(ctx.state()).toBeUndefined()
  ctx.dispose()
})

test("last exhausted model stays blocked after the primary becomes available again", async () => {
  const ctx = await retrySession()
  for (let i = 0; i < 3; i++) expect(await ctx.retry(limited)).toBe(0)
  expect(await ctx.retry({ ...limited, retryAfterMs: 600000 })).toBe(285000)
  expect(ctx.switches).toEqual([composer, flash, go])
  expirePrimary(ctx.state())
  await ctx.prompt()
  expect(ctx.session.model).toEqual(haiku)
  expect(await ctx.retry(limited)).toBe(285000)
  expect(ctx.switches).toEqual([composer, flash, go, haiku])
  ctx.dispose()
})

test("busy implement keeps effort, priority and the original decision when exhausted", async () => {
  const ctx = await retrySession("cooldown-expiry", true, "implement")
  expect(await ctx.retry({ type: "provider.go-active" })).toBe(285000)
  expect(await ctx.retry({ type: "provider.no-route" })).toBe(285000)
  expect(await ctx.retry({ type: "provider.go-active", status: 429 })).toBe(0)
  expect(await ctx.retry({ type: "provider.go-limit" })).toBe(0)
  expect(await ctx.retry(limited)).toBe(0)
  expect(await ctx.retry(limited)).toBe(285000)
  expect(ctx.switches).toEqual([implement[1], implement[2], composer])
  expect(ctx.state().role).toBe("implement")
  ctx.dispose()
})

test("no available replacement leaves the host decision and role untouched", async () => {
  const ctx = await retrySession("cooldown-expiry", true, "implement")
  ctx.disabled.push(...implement)
  expect(await ctx.retry(limited)).toBe(285000)
  expect(ctx.state()).toBeUndefined()
  expect(ctx.switches).toEqual([])
  ctx.dispose()
})

test("only attributed failures trigger fallback after a step", async () => {
  for (const [error, moves] of [
    [{ type: "provider.go-active", status: 429 }, true],
    [{ type: "provider.go-active" }, false],
    [{ type: "provider.go-limit" }, true],
    [{ type: "provider.auth", status: 429 }, false],
    [{ type: "provider.no-route" }, true],
  ] as const) {
    const ctx = await retrySession("cooldown-expiry", true, "implement")
    await ctx.prompt()
    await ctx.failed(10, error, implement[0])
    expect(ctx.session.model).toEqual(implement[0])
    await ctx.step(20)
    await ctx.failed(30, error)
    expect(ctx.session.model).toEqual(implement[moves ? 1 : 0])
    ctx.dispose()
  }
})
test("stale failures do not restore a one-shot early with fallback disabled", async () => {
  const ctx = await retrySession("cooldown-expiry", false)
  ctx.session.model = flash
  await ctx.prompt("@light task")
  await ctx.step(30)
  await ctx.failed(20, limited)
  expect(ctx.session.model).toEqual(haiku)
  await ctx.failed(40, limited)
  expect(ctx.session.model).toEqual(flash)
  expect(ctx.state()).toBeUndefined()
  ctx.dispose()
})

test("a late failure after retry does not advance the replacement a second time", async () => {
  const ctx = await retrySession()
  await ctx.prompt()
  await ctx.step(10)
  expect(await ctx.retry(limited)).toBe(0)
  ctx.state().cooldowns["anthropic/claude-haiku-5-5"] = Date.now() - 1
  await ctx.failed(20, limited)
  expect(ctx.switches).toEqual([haiku, composer])
  ctx.dispose()
})

test("a manual switch during the last lookup prevents a cooldown write", async () => {
  const ctx = await retrySession()
  for (let i = 0; i < 3; i++) expect(await ctx.retry(limited)).toBe(0)
  const before = structuredClone(ctx.state())
  ctx.onList(() => { ctx.session.model = flash })
  expect(await ctx.retry(limited)).toBe(285000)
  expect(ctx.state()).toEqual(before)
  expect(ctx.session.model).toEqual(flash)
  ctx.dispose()
})
test("a fresh failure blocks the replacement even when the primary can return", async () => {
  const ctx = await retrySession()
  expect(await ctx.retry(limited)).toBe(0)
  expirePrimary(ctx.state())
  ctx.session.time.idle = 3
  const now = Date.now()
  await ctx.step(now)
  await ctx.failed(now, { ...limited, response: { headers: { "Retry-After": "120" } } })
  expect(ctx.session.model).toEqual(haiku)
  expect(ctx.state().cooldowns["cursor/composer-2.5"]).toBe(now + 120000)
  expect(await ctx.retry(limited)).toBe(0)
  expect(ctx.switches).toEqual([composer, haiku, flash])
  ctx.dispose()
})

test("a failed event does not stop one-shot restore, fallback or later events", async () => {
  const ctx = await retrySession()
  ctx.session.model = flash
  await ctx.prompt("@light task")
  await ctx.brokenEvent()
  await ctx.step(10)
  await ctx.failed(20, limited)
  expect(ctx.session.model).toEqual(flash)
  expect(ctx.state()).toBeUndefined()

  ctx.session.model = haiku
  await ctx.prompt()
  await ctx.brokenEvent()
  await ctx.step(30)
  await ctx.failed(40, limited)
  expect(ctx.session.model).toEqual(composer)
  ctx.dispose()
})

test("a failed event does not stop the Codex account route reset", async () => {
  const sessionID = "ses_codex"
  const model = { providerID: "openai", id: "gpt" }
  const events = channel<unknown>()
  const hooks = new Map<string, (event: unknown) => Promise<void>>()
  const dispose = await plugin.setup({
    options: { roles: { default: ["openai/gpt"] }, codexAccountOrder: ["first", "second"] },
    location: { directory: "/work" },
    agent: { get: async () => ({ data: {} }) },
    model: { list: async () => ({ data: [] }) },
    integration: {
      get: async () => ({ data: { connections: ["first", "second"].map(id => (
        { id, label: id, type: "credential", method: "oauth" }
      )) } }),
      connection: { resolve: async ({ id }: { id: string }) => ({
        type: "oauth", methodID: "chatgpt-browser", access: "test", expires: Date.now() + 60000, metadata: { accountId: id },
      }) },
    },
    event: { subscribe: () => events },
    rpc: { register: async () => ({ events: { emit: async () => {} } }) },
    storage: {
      scan: async () => ({ entries: [] }),
      get: async (key: string) => {
        if (key === "ses_other") throw new Error("storage unavailable")
      },
      set: async () => {},
      remove: async () => {},
    },
    session: {
      get: async () => ({ time: {} }),
      switchModel: async () => {},
      hook: async (name: string, fn: (event: unknown) => Promise<void>) => { if (!hooks.has(name)) hooks.set(name, fn) },
    },
    command: { transform: async () => {} },
  })
  const request = new Request("https://chatgpt.com/backend-api/codex/responses")
  await hooks.get("http.request")!({ sessionID, model, kind: "primary", request })
  await hooks.get("http.response")!({ sessionID, model, kind: "primary", request, response: new Response("", { status: 429 }) })
  events.push({ type: "session.execution.succeeded", created: 1, data: { sessionID: "ses_other" } })
  events.push({ type: "session.execution.interrupted", created: 2, data: { sessionID } })
  await new Promise(resolve => setImmediate(resolve))
  const event = { sessionID, model, error: { type: "provider.rate-limit" }, decision: { retry: true, delay: 1000 } }
  await hooks.get("retry")!(event)
  expect(event.decision.delay).toBe(1000)
  dispose()
})

const start = Date.parse("2026-01-01T00:00:00Z")

async function returnsAt(ms: number, error: unknown = limited, extra: Record<string, unknown> = {}) {
  setSystemTime(start)
  const ctx = await retrySession("cooldown-expiry", true, "light", extra)
  try {
    expect(await ctx.retry(error)).toBe(0)
    setSystemTime(start + ms - 1)
    await ctx.prompt()
    expect(ctx.session.model).toEqual(composer)
    setSystemTime(start + ms)
    await ctx.prompt()
    expect(ctx.session.model).toEqual(haiku)
  } finally {
    ctx.dispose()
    setSystemTime()
  }
}

test("the primary model returns no earlier than five minutes by default", () => returnsAt(300000))

test("a longer Retry-After delays the return beyond the minimum", () => returnsAt(600000, { ...limited, retryAfterMs: 600000 }))

test("the minimum delay before the return is configurable", async () => {
  await returnsAt(60000, limited, { fallbackRevertDelayMs: 60000 })
  await returnsAt(30000, limited, { fallbackRevertDelayMs: 0 })
  await expect(retrySession("cooldown-expiry", true, "light", { fallbackRevertDelayMs: -1 })).rejects.toThrow("fallbackRevertDelayMs")
})

test("a saved delay applies to the current fallback and survives clients that omit it", async () => {
  setSystemTime(start)
  const ctx = await retrySession()
  try {
    expect(await ctx.retry(limited)).toBe(0)
    const saved = await ctx.rpc("setFallback", { enabled: true, revert: "cooldown-expiry", revertDelayMs: 60000 })
    expect(saved.fallbackRevertDelayMs).toBe(60000)
    const kept = await ctx.rpc("setFallback", { enabled: true, revert: "cooldown-expiry" })
    expect(kept.fallbackRevertDelayMs).toBe(60000)
    setSystemTime(start + 60000)
    await ctx.prompt()
    expect(ctx.session.model).toEqual(haiku)
  } finally {
    ctx.dispose()
    setSystemTime()
  }
})

test("the delay does not hold back the next backup or an explicit selection", async () => {
  setSystemTime(start)
  const ctx = await retrySession()
  try {
    expect(await ctx.retry(limited)).toBe(0)
    setSystemTime(start + 60000)
    ctx.session.time.idle = 3
    await ctx.step(start + 60000)
    await ctx.failed(start + 60000, limited)
    expect(ctx.session.model).toEqual(flash)
    await ctx.prompt("@light task")
    expect(ctx.session.model).toEqual(haiku)
  } finally {
    ctx.dispose()
    setSystemTime()
  }
})

test("an exhausted chain returns to a recovered primary without waiting for the delay", async () => {
  setSystemTime(start)
  const ctx = await retrySession()
  try {
    for (let i = 0; i < 3; i++) expect(await ctx.retry(limited)).toBe(0)
    expect(await ctx.retry(limited)).toBe(285000)
    setSystemTime(start + 30000)
    ctx.session.time.idle = 3
    await ctx.step(start + 30000)
    await ctx.failed(start + 30000, limited)
    expect(ctx.session.model).toEqual(haiku)
  } finally {
    ctx.dispose()
    setSystemTime()
  }
})

test("a rejected background fallback is reported instead of left unhandled", async () => {
  const ctx = await retrySession()
  const warn = spyOn(console, "warn").mockImplementation(() => {})
  try {
    await ctx.prompt()
    await ctx.step(10)
    // fallbackLocked catches lookup errors itself; only a failure while reporting one can escape it.
    ctx.onList(() => {
      throw Object.defineProperty(new Error(), "message", { get() {
        ctx.onList(() => {})
        throw new Error("unreadable error")
      } })
    })
    await ctx.failed(20, limited)
    expect(warn).toHaveBeenCalledWith("opencode-roles: fallback skipped", "unreadable error")
  } finally {
    warn.mockRestore()
    ctx.dispose()
  }
})

test("an explicit parent model keeps the role fallback", async () => {
  const ctx = await retrySession("cooldown-expiry", true, "light", {}, true)
  await ctx.prompt("task", haiku)
  expect(ctx.state().role).toBe("light")
  expect(ctx.session.model).toEqual(haiku)
  expect(ctx.switches).toEqual([])
  expect(await ctx.retry(limited)).toBe(0)
  expect(ctx.session.model).toEqual(composer)
  expect(ctx.switches).toEqual([composer])
  ctx.dispose()
})

test("a manual model outside the role chain falls back to the first available model", async () => {
  const manual = { providerID: "openai", id: "gpt-6.3-astra-fast", variant: "high" }
  const ctx = await retrySession("cooldown-expiry", true, "light", {}, true)
  ctx.session.model = manual
  await ctx.prompt("task", manual)
  expect(ctx.state().role).toBe("light")
  expect(ctx.state().model).toBe("openai/gpt-6.3-astra-fast#high")
  expect(await ctx.retry(limited, manual)).toBe(0)
  expect(ctx.session.model).toEqual(haiku)
  expect(ctx.state().primary).toEqual(manual)
  ctx.dispose()
})

test("automatic child roles still switch when the host supplies model metadata", async () => {
  const ctx = await retrySession()
  await ctx.prompt("task", haiku)
  expect(await ctx.retry(limited)).toBe(0)
  expect(ctx.session.model).toEqual(composer)
  ctx.dispose()
})

test("explicit role binding keeps fallback after a desktop model choice", async () => {
  const ctx = await retrySession("cooldown-expiry", true, "light", {}, true)
  await ctx.prompt("task", haiku)
  expect(ctx.state().role).toBe("light")
  await ctx.rpc("select", { sessionID: "ses_child", role: "light" })
  await ctx.prompt("continue", haiku)
  expect(await ctx.retry(limited)).toBe(0)
  expect(ctx.session.model).toEqual(composer)
  ctx.dispose()
})

test("a new manual model keeps the role fallback in a parent session", async () => {
  const ctx = await retrySession("cooldown-expiry", true, "light", {}, true)
  await ctx.prompt()
  expect(await ctx.retry(limited)).toBe(0)
  ctx.session.model = haiku
  await ctx.prompt("continue", haiku)
  expect(ctx.state().role).toBe("light")
  expect(ctx.state().model).toBe("anthropic/claude-haiku-5-5#low")
  expect(ctx.state().primary).toBeUndefined()
  expect(await ctx.retry(limited)).toBe(0)
  expect(ctx.session.model).toEqual(composer)
  ctx.dispose()
})

test("account rotation runs before the role changes the model", async () => {
  const key = Symbol.for("eremezov.opencode.account-rotation")
  const global = globalThis as { [key: symbol]: unknown }
  let available = true
  global[key] = new Set([async (event: any) => {
    event.decision = available ? { retry: true, delay: 0 } : { retry: false }
    return available
  }])
  try {
    const ctx = await retrySession()
    expect(await ctx.retry(limited)).toBe(0)
    expect(ctx.switches).toEqual([])
    available = false
    await ctx.retry(limited)
    expect(ctx.switches).toEqual([composer])
  } finally {
    delete global[key]
  }
})

// OpenCode fails such a turn while it resolves the model: no step starts and no retry hook runs.
const unavailable = (model: Model) => (
  { type: "provider.no-route", message: `Model unavailable: ${model.providerID}/${model.id}` }
)

test("a model that left the catalog hands the session to the next one without a step or a prompt", async () => {
  const ctx = await retrySession("cooldown-expiry", true, "implement")
  await ctx.prompt()
  ctx.disabled.push(implement[0])
  await ctx.failed(10, unavailable(implement[0]))
  expect(ctx.session.model).toEqual(implement[1])
  expect(ctx.state().model).toBe("opencode-go/deepseek-v4.1-flash#high")
  // The same failure seen twice must not skip a model.
  await ctx.failed(10, unavailable(implement[0]))
  expect(ctx.switches).toEqual([implement[0], implement[1]])
  ctx.dispose()
})

test("a failure without a step moves only its own model, in its own location, for a missing route", async () => {
  const ctx = await retrySession("cooldown-expiry", true, "implement")
  await ctx.prompt()
  await ctx.failed(10, unavailable({ ...implement[0], id: `${implement[0].id}-2` }))
  await ctx.failed(11, { type: "provider.no-route" })
  await ctx.failed(12, limited)
  ctx.session.location.directory = "/other"
  await ctx.failed(13, unavailable(implement[0]))
  expect(ctx.session.model).toEqual(implement[0])
  ctx.dispose()
})

test("an unavailable last model returns to any model of the chain that is not cooling down", async () => {
  const ctx = await retrySession()
  await ctx.prompt()
  for (let i = 0; i < 3; i++) expect(await ctx.retry(limited)).toBe(0)
  expect(ctx.session.model).toEqual(go)
  delete ctx.state().cooldowns["cursor/composer-2.5"]
  ctx.session.time.idle = 3
  ctx.disabled.push(go)
  await ctx.failed(20, unavailable(go))
  expect(ctx.session.model).toEqual(composer)
  expect(ctx.state().primary).toEqual(haiku)
  ctx.dispose()
})

// Fleet mail, goals and finished shells start turns with synthetic inputs, and those never reach the prompt hook.
test("a session driven by synthetic inputs returns to its primary model at the end of a turn", async () => {
  const ctx = await retrySession()
  expect(await ctx.retry(limited)).toBe(0)
  await ctx.step(10)
  await ctx.succeeded(20)
  expect(ctx.session.model).toEqual(composer)
  expirePrimary(ctx.state())
  await ctx.step(30)
  await ctx.succeeded(40)
  expect(ctx.session.model).toEqual(haiku)
  expect(ctx.state().primary).toBeUndefined()
  await ctx.succeeded(50)
  expect(ctx.switches).toEqual([composer, haiku])
  ctx.dispose()
})

test("the end of a turn keeps the backup when returning is off or the user chose the model", async () => {
  const never = await retrySession("never")
  expect(await never.retry(limited)).toBe(0)
  expirePrimary(never.state())
  await never.succeeded(20)
  expect(never.session.model).toEqual(composer)
  never.dispose()

  const manual = await retrySession()
  expect(await manual.retry(limited)).toBe(0)
  expirePrimary(manual.state())
  manual.session.model = flash
  await manual.succeeded(20)
  expect(manual.session.model).toEqual(flash)
  expect(manual.state().primary).toBeUndefined()
  manual.dispose()
})

test("a session no user ever wrote to leaves its failed model", async () => {
  const ctx = await retrySession("cooldown-expiry", true, "implement")
  await ctx.succeeded(5)
  expect(ctx.state()).toBeUndefined()
  ctx.disabled.push(implement[0])
  await ctx.failed(10, unavailable(implement[0]))
  expect(ctx.session.model).toEqual(implement[1])
  expect(ctx.state().role).toBe("implement")
  ctx.dispose()
})

// The chain of a Fleet lead: the original model waits for a weekly limit, the next one only for a minute.
test("a session climbs back to the best spare while its original model is away for days", async () => {
  const ctx = await retrySession("cooldown-expiry", true, "implement")
  await ctx.prompt()
  expect(await ctx.retry({ ...limited, retryAfterMs: 3 * 24 * 60 * 60_000 })).toBe(0)
  expect(await ctx.retry(limited)).toBe(0)
  expect(await ctx.retry({ ...limited, retryAfterMs: 60 * 60_000 })).toBe(0)
  expect(ctx.session.model).toEqual(implement[3])
  await ctx.succeeded(20)
  expect(ctx.session.model).toEqual(implement[3])

  // Within the delay nothing moves, even once the second model is free again.
  ctx.state().cooldowns["opencode-go/deepseek-v4.1-flash"] = Date.now() - 1
  await ctx.succeeded(30)
  expect(ctx.session.model).toEqual(implement[3])
  ctx.state().spareSince = 0
  await ctx.succeeded(40)
  expect(ctx.session.model).toEqual(implement[1])
  expect(ctx.state().primary).toEqual(implement[0])

  ctx.state().cooldowns["opencode/deepseek-v4.1-flash-free"] = Date.now() - 1
  ctx.state().fallbackAt = 0
  await ctx.succeeded(50)
  expect(ctx.session.model).toEqual(implement[0])
  expect(ctx.state().primary).toBeUndefined()
  expect(ctx.state().spareSince).toBeUndefined()
  ctx.dispose()
})

test("a spare never climbs past the model the user chose", async () => {
  const ctx = await retrySession("cooldown-expiry", true, "implement", {}, true)
  await ctx.prompt("continue")
  ctx.session.model = implement[1]
  await ctx.prompt("continue", implement[1])
  expect(await ctx.retry({ ...limited, retryAfterMs: 60 * 60_000 })).toBe(0)
  expect(ctx.session.model).toEqual(implement[2])
  ctx.state().spareSince = 0
  await ctx.succeeded(20)
  expect(ctx.session.model).toEqual(implement[2])
  ctx.dispose()
})

test("a role selected without its first model takes that model once it appears", async () => {
  const ctx = await retrySession("cooldown-expiry", true, "implement")
  ctx.session.time.idle = 3
  ctx.disabled.push(implement[0])
  setSystemTime(new Date(Date.now() + 60_000))
  await ctx.rpc("select", { sessionID: "ses_child", role: "implement" })
  expect(ctx.session.model).toEqual(implement[1])
  ctx.disabled.length = 0
  ctx.state().spareSince = 0
  await ctx.succeeded(20)
  expect(ctx.session.model).toEqual(implement[0])
  expect(ctx.state().spareSince).toBeUndefined()
  setSystemTime()
  ctx.dispose()
})

test("a role selected right after the start waits for its first model to load", async () => {
  const ctx = await retrySession("cooldown-expiry", true, "implement")
  ctx.session.time.idle = 3
  ctx.disabled.push(implement[0])
  setTimeout(() => { ctx.disabled.length = 0 }, 250)
  await ctx.rpc("select", { sessionID: "ses_child", role: "implement" })
  expect(ctx.switches).toEqual([implement[0]])
  ctx.dispose()
})

const astra = { providerID: "openai", id: "gpt-6.3-astra", variant: "medium" }
const grok = { providerID: "cursor", id: "grok-4.7", variant: "medium" }
const ref = (model: Model) => `${model.providerID}/${model.id}:${model.variant}`

/** Sessions and storage outlive the plugin: OpenCode sets it up again with every edit of its options. */
function editableRoles() {
  const values = new Map<string, any>()
  const sessions = new Map<string, any>()
  const hooks = new Map<string, any>()
  const switches: string[] = []
  const missing = new Set<string>()
  const catalog = new Map([haiku, { ...haiku, variant: "medium" }, composer, flash, astra, { ...astra, variant: "low" }, grok]
    .map((model) => [ref(model), model]))
  let events = channel<unknown>()
  let handlers: any
  let dispose = () => {}
  return {
    values, switches, missing,
    add(id: string, extra: Record<string, unknown> = {}) {
      const session = {
        agent: "build", model: undefined as Model | undefined, outcome: "succeeded",
        location: { directory: "/work" }, time: { busy: 1, idle: Date.now() }, ...extra,
      }
      sessions.set(id, session)
      return session
    },
    async edit(roles: Record<string, Model[]>, agentRoles: Record<string, string> = {}, extra: Record<string, unknown> = {}) {
      dispose()
      events = channel()
      dispose = await plugin.setup({
        options: {
          roles: Object.fromEntries(Object.entries(roles).map(([name, chain]) => [name, chain.map(ref)])), agentRoles, ...extra,
        },
        location: { directory: "/work" },
        agent: { get: async () => ({ data: {} }) },
        model: { list: async () => {
          const byID = new Map<string, any>()
          for (const [key, { providerID, id, variant }] of catalog) {
            if (missing.has(key)) continue
            const entry = byID.get(`${providerID}/${id}`) ?? { providerID, id, enabled: true, status: "active", variants: [] }
            entry.variants.push({ id: variant })
            byID.set(`${providerID}/${id}`, entry)
          }
          return { data: [...byID.values()] }
        } },
        event: { subscribe: () => events },
        rpc: { register: async (_: unknown, registered: unknown) => {
          handlers = registered
          return { events: { emit: async () => {} } }
        } },
        storage: {
          get: async (key: string) => structuredClone(values.get(key)),
          set: async (key: string, value: unknown) => { values.set(key, structuredClone(value)) },
          remove: async (key: string) => { values.delete(key) },
          // Pages of one entry, so a loop that ignores `next` is caught.
          scan: async ({ prefix, after = "" }: { prefix: string; after?: string }) => {
            const keys = [...values.keys()].filter((key) => key.startsWith(prefix) && key > after).sort()
            return { entries: keys.slice(0, 1).map((key) => ({ key, value: structuredClone(values.get(key)) })), next: keys[1] && keys[0] }
          },
        },
        session: {
          get: async ({ sessionID }: { sessionID: string }) => structuredClone(sessions.get(sessionID)),
          switchModel: async ({ sessionID, model }: { sessionID: string; model: Model }) => {
            switches.push(sessionID)
            sessions.get(sessionID).model = model
          },
          hook: async (name: string, fn: unknown) => { hooks.set(name, fn) },
        },
        command: { transform: async () => {} },
      })
      await Bun.sleep(20)
    },
    select: (sessionID: string, role: string, model?: string) => handlers.select({ sessionID, role, model }, {}),
    prompt: (sessionID: string, model?: Model) => hooks.get("prompt")({
      sessionID, prompt: { text: "next" },
      metadata: model ? { model: { providerID: model.providerID, modelID: model.id, variant: model.variant } } : {},
    }),
    async ends(sessionID: string, type = "succeeded") {
      sessions.get(sessionID).time.idle = Date.now()
      events.push({ type: `session.execution.${type}`, created: Date.now(), data: { sessionID } })
      await Bun.sleep(20)
    },
    retry: (sessionID: string, error: unknown) => hooks.get("retry")({
      sessionID, agent: "build", model: sessions.get(sessionID).model, error, attempt: 2, decision: { retry: true, delay: 1 },
    }),
    dispose: () => dispose(),
  }
}

const fleetLead = { metadata: { fleet: { level: "domain-lead" } } }

test("an edited role reaches an idle Fleet session at once and a busy one after its turn", async () => {
  const world = editableRoles()
  await world.edit({ lead: [composer, grok] })
  const waiting = world.add("ses_waiting", fleetLead)
  const working = world.add("ses_working", fleetLead)
  await world.select("ses_waiting", "lead")
  await world.select("ses_working", "lead")
  working.time = { busy: Date.now(), idle: 0 }

  await world.edit({ lead: [astra, grok] })
  expect(waiting.model).toEqual(astra)
  expect(working.model).toEqual(composer)
  await world.ends("ses_working")
  expect(working.model).toEqual(astra)

  // Effort alone is an edit too, and an unchanged role switches nothing.
  await world.edit({ lead: [{ ...astra, variant: "low" }, grok] })
  expect(waiting.model).toEqual({ ...astra, variant: "low" })
  const count = world.switches.length
  await world.edit({ lead: [{ ...astra, variant: "low" }, grok] })
  await world.ends("ses_waiting")
  // Only the spare changed: the session keeps its model.
  await world.edit({ lead: [{ ...astra, variant: "low" }, composer] })
  expect(world.switches.length).toBe(count)
  world.dispose()
})

test("an ordinary chat takes an edited role with its next prompt and is not touched before", async () => {
  const world = editableRoles()
  await world.edit({ default: [composer, grok] }, { build: "default" })
  const chat = world.add("ses_chat")
  await world.prompt("ses_chat")
  expect(chat.model).toEqual(composer)
  await world.edit({ default: [astra, grok] }, { build: "default" })
  expect(chat.model).toEqual(composer)
  await world.prompt("ses_chat")
  expect(chat.model).toEqual(astra)
  world.dispose()
})

test("a model the user chose stays when the role is edited", async () => {
  const world = editableRoles()
  await world.edit({ default: [composer, grok] }, { build: "default" })
  const picked = world.add("ses_picked", { ...fleetLead, model: astra })
  await world.prompt("ses_picked", astra)
  const switched = world.add("ses_switched", fleetLead)
  await world.prompt("ses_switched")
  switched.model = astra
  await world.prompt("ses_switched")
  const requested = world.add("ses_requested", fleetLead)
  await world.select("ses_requested", "default", ref(grok))

  await world.edit({ default: [flash, composer] }, { build: "default" })
  for (const id of ["ses_picked", "ses_switched", "ses_requested"]) {
    await world.prompt(id)
    await world.ends(id)
  }
  expect([picked.model, switched.model, requested.model]).toEqual([astra, astra, grok])

  // A limit still moves it along the role, and it comes back to the chosen model.
  await world.retry("ses_picked", limited)
  expect(picked.model).toEqual(flash)
  world.values.get("ses_picked").cooldowns = {}
  world.values.get("ses_picked").fallbackAt = 0
  await world.ends("ses_picked")
  expect(picked.model).toEqual(astra)
  world.dispose()
})

test("a session on a spare model moves to the edited chain without its limited model", async () => {
  const world = editableRoles()
  await world.edit({ lead: [composer, flash] })
  const lead = world.add("ses_lead", fleetLead)
  await world.select("ses_lead", "lead")
  await world.retry("ses_lead", { ...limited, retryAfterMs: 60 * 60_000 })
  expect(lead.model).toEqual(flash)

  await world.edit({ lead: [composer, astra, flash] })
  expect(lead.model).toEqual(astra)
  expect(world.values.get("ses_lead").primary).toBeUndefined()
  world.values.get("ses_lead").cooldowns = {}
  world.values.get("ses_lead").spareSince = 0
  await world.ends("ses_lead")
  expect(lead.model).toEqual(composer)
  world.dispose()
})

test("a removed role leaves its session as it is until the role returns", async () => {
  const world = editableRoles()
  await world.edit({ lead: [composer, flash], other: [grok] })
  const lead = world.add("ses_lead", fleetLead)
  await world.select("ses_lead", "lead")
  await world.edit({ other: [grok] })
  await world.prompt("ses_lead")
  await world.ends("ses_lead")
  expect(lead.model).toEqual(composer)
  await world.edit({ other: [grok], lead: [astra] })
  expect(lead.model).toEqual(astra)
  world.dispose()
})

test("a session bound by an earlier version follows only from the role's first model", async () => {
  const world = editableRoles()
  world.add("ses_first", { ...fleetLead, model: composer })
  world.add("ses_other", { ...fleetLead, model: grok })
  world.values.set("ses_first", { role: "lead", model: "cursor/composer-2.5#Standard" })
  world.values.set("ses_other", { role: "lead", model: "cursor/grok-4.7#medium" })
  await world.edit({ lead: [composer, flash] })
  await world.edit({ lead: [astra] })
  expect(world.switches).toEqual(["ses_first"])
  world.dispose()
})

test("an edit does not move sessions of another place, old ones or one-shot turns", async () => {
  const world = editableRoles()
  await world.edit({ lead: [composer, flash] })
  for (const id of ["ses_elsewhere", "ses_old", "ses_off"]) {
    world.add(id, fleetLead)
    await world.select(id, "lead")
  }
  Object.assign(world.add("ses_elsewhere", fleetLead), { model: composer, location: { directory: "/other" } })
  Object.assign(world.add("ses_old", fleetLead), { model: composer, time: { busy: 1, idle: Date.now() - 8 * 24 * 60 * 60_000 } })
  world.values.set("ses_off", { role: "off" })
  world.switches.length = 0
  await world.edit({ lead: [astra] })
  await world.ends("ses_elsewhere")
  await world.ends("ses_off")
  expect(world.switches).toEqual([])
  await world.ends("ses_old")
  expect(world.switches).toEqual(["ses_old"])
  world.dispose()
})

test("an edit waits for the new first model to load instead of moving sessions to a spare", async () => {
  const world = editableRoles()
  await world.edit({ lead: [composer, flash] })
  const lead = world.add("ses_lead", fleetLead)
  await world.select("ses_lead", "lead")
  world.missing.add(ref(astra)).add(ref({ ...astra, variant: "low" }))
  setTimeout(() => world.missing.clear(), 250)
  await world.edit({ lead: [astra, grok] })
  expect(lead.model).toEqual(composer)
  await Bun.sleep(400)
  expect(lead.model).toEqual(astra)
  world.dispose()
})

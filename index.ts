import { readFile } from "node:fs/promises"
import { setupCodexAccounts, type CodexRoutingContext } from "./codex-accounts.js"

interface Model {
  providerID: string
  id: string
  variant?: string
}

interface CatalogModel extends Model {
  enabled: boolean
  status: string
  variants: ReadonlyArray<{ id: string }>
}

interface Session {
  agent?: string
  model?: Model
  outcome?: string
  time: { busy?: number | Date; idle?: number | Date }
}

interface Selection {
  role: string
  agent?: string
  model?: string
  primary?: Model
  cooldowns?: Record<string, number>
}

interface Failed {
  model: Model
  error: string
  failedAt: number
  retryAfterMs?: number
}

const eventTypes = [
  "session.step.started", "session.execution.failed", "session.execution.started",
  "session.execution.succeeded", "session.execution.interrupted", "session.deleted", "session.moved",
] as const

type SessionEvent = {
  type: typeof eventTypes[number]
  created: number
  location?: { directory: string }
  data: { sessionID: string; model?: Model; error?: { type: string; retryAfterMs?: number } }
}

type Context = CodexRoutingContext & {
  options: {
    roles?: Record<string, readonly string[]>
    agentRoles?: Record<string, string>
    fallback?: boolean
    fallbackRevertPolicy?: "cooldown-expiry" | "never"
    codexAccountOrder?: readonly string[]
  }
  location: { directory: string }
  agent: { get(input: { agentID: string }): Promise<{ data: { model?: Model } }> }
  model: { list(): Promise<{ data: readonly CatalogModel[] }> }
  event: { subscribe(options: { types: typeof eventTypes; signal: AbortSignal }): AsyncIterable<SessionEvent> }
  storage: {
    get(key: string): Promise<Selection | undefined>
    set(key: string, value: Selection): Promise<void>
    remove(key: string): Promise<void>
  }
  session: {
    get(input: { sessionID: string }): Promise<Session>
    switchModel(input: { sessionID: string; model: Model }): Promise<void>
    hook(name: "prompt", callback: (input: { sessionID: string }) => Promise<void>): Promise<unknown>
  }
  command: {
    transform(callback: (editor: { add(command: {
      name: string
      description: string
      execute(input: { sessionID: string; prompt: { text?: string } }): Promise<void>
    }): void }) => void): Promise<unknown>
  }
}

function modelRef(model: Model): string {
  const variant = model.variant && model.variant !== "default" ? `#${model.variant}` : ""
  return `${model.providerID}/${model.id}${variant}`
}

function cooldownMs({ error, retryAfterMs }: Failed): number {
  if (retryAfterMs && retryAfterMs > 0) return retryAfterMs
  // OMP's backoffs for the structured classes OpenCode exposes.
  switch (error) {
    case "provider.rate-limit": return 30_000
    case "provider.internal": return 20_000
    case "provider.quota":
    case "provider.free-limit":
    case "provider.go-limit":
    case "provider.chatgpt-limit":
    case "provider.chatgpt-workspace-limit":
    case "provider.model-budget-limit": return 30 * 60_000
    default: return 5 * 60_000
  }
}

function idle(session: Session): boolean {
  return session.time.busy === undefined || Number(session.time.busy) <= Number(session.time.idle)
}

async function loadSelector() {
  const bytes = await readFile(new URL("./roles.wasm", import.meta.url))
  const { instance } = await WebAssembly.instantiate(bytes)
  const engine = instance.exports as {
    memory: WebAssembly.Memory
    reserve(length: number): number
    run(): number
    output(): number
  }
  const encoder = new TextEncoder()
  const decoder = new TextDecoder()

  return async function select(ctx: Context, chain: readonly string[], args: string[]): Promise<Model | undefined> {
    const { data } = await ctx.model.list()
    const catalog = data.filter((model) => model.enabled && model.status === "active").map((model) =>
      [model.providerID, model.id, ...model.variants.map(({ id }) => id)].join("\t"))
    const input = encoder.encode(`${args.join("\n")}\n\n${chain.join("\n")}\n\n${catalog.join("\n")}`)
    const offset = engine.reserve(input.length)
    new Uint8Array(engine.memory.buffer, offset, input.length).set(input)
    const size = engine.run()
    if (size < 0) throw new Error("opencode-roles: invalid model selection input")
    if (!size) return
    const value = decoder.decode(new Uint8Array(engine.memory.buffer, engine.output(), size))
    const [selector, variant] = value.split("#", 2)
    const slash = selector.indexOf("/")
    return { providerID: selector.slice(0, slash), id: selector.slice(slash + 1), ...(variant ? { variant } : {}) }
  }
}

export default {
  id: "local.opencode-roles",
  async setup(ctx: Context) {
    const roles = new Map(Object.entries(ctx.options.roles ?? {}))
    if (!roles.size) throw new Error("opencode-roles: configure at least one role")
    const agentRoles = new Map(Object.entries(ctx.options.agentRoles ?? {}))
    for (const [agent, role] of agentRoles) {
      if (!roles.has(role)) throw new Error(`opencode-roles: unknown role @${role} for agent ${agent}`)
    }
    const select = await loadSelector()
    const active = new Map<string, Model>()
    const pending = new Map<string, Failed>()
    const controller = new AbortController()
    const accountOrder = ctx.options.codexAccountOrder
    const forgetAccount = accountOrder?.length ? await setupCodexAccounts(ctx, accountOrder) : undefined

    async function apply(sessionID: string, model: Model, state: Omit<Selection, "model">) {
      await ctx.session.switchModel({ sessionID, model })
      await ctx.storage.set(sessionID, { ...state, model: modelRef(model) })
    }

    await ctx.command.transform((editor) => editor.add({
      name: "role",
      description: `Select model role for this session: ${[...roles.keys()].join(", ")}; off disables fallback`,
      async execute({ sessionID, prompt }) {
        const role = (prompt.text ?? "").trim().replace(/^@/, "")
        if (role === "off") {
          pending.delete(sessionID)
          await ctx.storage.set(sessionID, { role })
          return
        }
        const chain = roles.get(role)
        if (!chain) throw new Error(`Usage: /role <${[...roles.keys(), "off"].join(" | ")}>`)
        if (!idle(await ctx.session.get({ sessionID }))) throw new Error("Wait for the current turn before changing role")
        const model = await select(ctx, chain, ["first"])
        if (!model) throw new Error(`No available model for @${role}`)
        pending.delete(sessionID)
        await apply(sessionID, model, { role })
      },
    }))

    const fallback = ctx.options.fallback !== false
    if (!fallback && !agentRoles.size && !forgetAccount) return

    await ctx.session.hook("prompt", async ({ sessionID }) => {
      const failure = pending.get(sessionID)
      pending.delete(sessionID)
      try {
        const bound = await ctx.storage.get(sessionID)
        if (bound?.role === "off") return
        const revert = fallback && ctx.options.fallbackRevertPolicy !== "never" ? bound?.primary : undefined
        if (!agentRoles.size && !failure && !revert) return

        const session = await ctx.session.get({ sessionID })
        if (!idle(session)) return
        const currentModel = session.model && modelRef(session.model)
        async function unchanged() {
          const [latest, latestBound] = await Promise.all([ctx.session.get({ sessionID }), ctx.storage.get(sessionID)])
          return idle(latest) && latest.time.idle?.valueOf() === session.time.idle?.valueOf()
            && latest.agent === session.agent
            && (latest.model && modelRef(latest.model)) === currentModel
            && JSON.stringify(latestBound) === JSON.stringify(bound)
        }

        const agent = session.agent
        const automaticRole = agent && agentRoles.get(agent)
        const agentChanged = bound?.agent !== undefined && (bound.agent !== agent || bound.role !== automaticRole)
        if (agent && automaticRole && (!bound || agentChanged)) {
          if (currentModel !== undefined && currentModel !== bound?.model) {
            // An explicitly chosen model wins over the model configured in the agent's frontmatter.
            const configured = (await ctx.agent.get({ agentID: agent })).data.model
            if (!configured || modelRef(configured) !== currentModel) return
          }
          const next = await select(ctx, roles.get(automaticRole)!, ["first"])
          if (next && await unchanged()) await apply(sessionID, next, { role: automaticRole, agent })
          return
        }
        if (agentChanged) {
          if (await unchanged()) await ctx.storage.remove(sessionID)
          return
        }
        if (!fallback || (!failure && !revert) || (bound && bound.model !== currentModel)) return
        const now = Date.now()
        const cooldowns = Object.fromEntries(Object.entries(bound?.cooldowns ?? {}).filter(([, until]) => until > now))
        const role = bound?.role ?? "default"
        let primary = bound?.primary
        let next: Model | undefined
        if (revert && !cooldowns[`${revert.providerID}/${revert.id}`]) {
          const { data } = await ctx.model.list()
          if (data.some((model) => model.enabled && model.status === "active"
            && model.providerID === revert.providerID && model.id === revert.id
            && (!revert.variant || revert.variant === "default" || model.variants.some(({ id }) => id === revert.variant)))) {
            next = revert
            primary = undefined
          }
        }
        if (!next && failure && session.outcome === "failed") {
          const failed = failure.model
          if (session.model && (session.model.providerID !== failed.providerID || session.model.id !== failed.id
            || (session.model.variant && session.model.variant !== "default" && session.model.variant !== failed.variant))) return
          const chain = roles.get(role)
          if (!chain) return
          next = await select(ctx, chain, [
            bound ? "next" : "next-default", modelRef(failed), failure.error, ...Object.keys(cooldowns),
          ])
          if (!next) return
          primary ??= failed
          cooldowns[`${failed.providerID}/${failed.id}`] = failure.failedAt + cooldownMs(failure)
        }
        if (!next) return
        if (await unchanged()) {
          await apply(sessionID, next, {
            role, ...(bound?.agent ? { agent: bound.agent } : {}), ...(primary ? { primary } : {}), cooldowns,
          })
        }
      } catch (error) {
        console.warn("opencode-roles: fallback skipped", error instanceof Error ? error.message : error)
      }
    })

    if (!fallback && !forgetAccount) return

    void (async () => {
      for await (const event of ctx.event.subscribe({ types: eventTypes, signal: controller.signal })) {
        const { sessionID, model, error } = event.data
        if (event.type !== "session.step.started") forgetAccount?.(sessionID)
        if (!fallback) continue
        if (event.type === "session.step.started") {
          if (model && event.location?.directory === ctx.location.directory) active.set(sessionID, model)
          continue
        }
        const failed = active.get(sessionID)
        active.delete(sessionID)
        pending.delete(sessionID)
        if (event.type === "session.execution.failed" && failed && error) {
          pending.set(sessionID, { model: failed, error: error.type, failedAt: event.created, retryAfterMs: error.retryAfterMs })
        }
        if (event.type === "session.deleted") await ctx.storage.remove(sessionID)
      }
    })().catch((error) => {
      if (!controller.signal.aborted) console.warn("opencode-roles: event subscription stopped", error)
    })
    return () => controller.abort()
  },
}

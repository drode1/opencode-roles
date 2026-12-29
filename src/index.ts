import { readFile } from "node:fs/promises"
import { agentRoleDirectories, loadAgentRoleAliases } from "./agent-roles.js"
import { longerDelay } from "./quota-reset.js"
import { RoleSettings, RoleSettingsError, catalogKey, isRevertDelay, parseModel } from "./role-settings.js"
import { createRoleSettingsRpc } from "./rpc.js"

interface Model {
  providerID: string
  id: string
  variant?: string
}

interface CatalogModel extends Model {
  name?: string
  enabled: boolean
  status: string
  variants: ReadonlyArray<{ id: string }>
}

interface Session {
  parentID?: string
  agent?: string
  model?: Model
  outcome?: string
  location?: { directory: string }
  metadata?: { fleet?: unknown }
  time: { busy?: number | Date; idle?: number | Date }
}

interface OneShot {
  previous: Selection | null
  previousModel: Model
  role: string
}

interface Selection {
  role: string
  agent?: string
  model?: string
  primary?: Model
  fallbackAt?: number
  /** Since when the session works on a later model of its chain than the first one. */
  spareSince?: number
  /** The configured chain the model was taken from. A session with one follows later edits of its role. */
  chain?: string
  /** The user chose a model other than the role's first one, and it stays when the role is edited. */
  manual?: true
  cooldowns?: Record<string, number>
  oneShot?: OneShot
}

type PromptEvent = {
  sessionID: string
  prompt: { text?: string }
  metadata?: Record<string, unknown>
  delivery?: "steer" | "queue"
}

interface Failed {
  model: Model
  error: string
  failedAt: number
  retryAfterMs?: number
}

interface ErrorInfo {
  type: string
  message?: string
  status?: number
  retryAfterMs?: number
  response?: { body?: string; headers?: unknown }
}

interface RetryEvent {
  sessionID: string
  agent?: string
  model: Model
  error: ErrorInfo
  decision: { retry: false } | { retry: true; delay: number }
}

type SelectionErrorCode = "unknown_role" | "invalid_model" | "session_busy" | "no_model"

class SelectionError extends Error {
  constructor(readonly code: SelectionErrorCode, message: string) {
    super(message)
    this.name = "SelectionError"
  }
}

const eventTypes = [
  "session.step.started", "session.execution.failed", "session.execution.started",
  "session.execution.succeeded", "session.execution.interrupted", "session.deleted", "session.moved",
] as const

type SessionEvent = {
  type: typeof eventTypes[number]
  created: number
  location?: { directory: string }
  data: { sessionID: string; model?: Model; error?: ErrorInfo }
}

type SessionHook = {
  (name: "prompt", callback: (input: { sessionID: string }) => Promise<void>): Promise<unknown>
  (name: "retry", callback: (event: RetryEvent) => void | Promise<void>): Promise<unknown>
}

type Context = {
  options: {
    roles?: Record<string, readonly string[]>
    agentRoles?: Record<string, string>
    fallback?: boolean
    fallbackRevertPolicy?: "cooldown-expiry" | "never"
    fallbackRevertDelayMs?: number
  }
  location: { directory: string }
  agent: {
    get(input: { agentID: string }): Promise<{ data: { model?: Model } }>
    transform?: (callback: (editor: {
      get(agentID: string): { model?: Model } | undefined
    }) => void) => Promise<unknown>
  }
  model: { list(): Promise<{ data: readonly CatalogModel[] }> }
  event: { subscribe(options: { types: typeof eventTypes; signal: AbortSignal }): AsyncIterable<SessionEvent> }
  rpc: {
    register(
      contract: unknown,
      handlers: Record<string, (
        input: unknown,
        context: { signal: AbortSignal; error(type: string, message: string, data: { message: string }): unknown },
      ) => Promise<unknown>>,
    ): Promise<{ events: { emit(name: "selectionChanged", data: { sessionID: string }): Promise<void> } }>
  }
  storage: {
    get(key: string): Promise<unknown>
    set(key: string, value: unknown): Promise<void>
    remove(key: string): Promise<void>
    scan(options: { prefix: string; after?: string }): Promise<{ entries: readonly { key: string; value: unknown }[]; next?: string }>
  }
  session: {
    get(input: { sessionID: string }): Promise<Session>
    switchModel(input: { sessionID: string; model: Model }): Promise<void>
    hook: SessionHook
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

const rateLimitErrorTypes = new Set([
  "provider.rate-limit",
  "provider.quota",
  "provider.free-limit",
  "provider.go-limit",
  "provider.chatgpt-limit",
  "provider.chatgpt-workspace-limit",
  "provider.model-budget-limit",
])

function fallbackError(error: ErrorInfo, retry: boolean): string | undefined {
  const { type, status, message, response } = error
  const text = [type, message, response?.body].join("\n")
  if (status && status >= 400 && status < 500 && status !== 429 && status !== 408) return
  const permanent = /provider\.(auth|budget-limit|content-filter|unsupported-operation)|permission\.rejected|denied|not[-_ ]found|invalid[-_ ](request|api[-_ ]key)|authentication|unauthorized|forbidden|"status(?:_?code)?"\s*:\s*(400|401|403|404|422)\b/i
  if (permanent.test(text)) return
  if (rateLimitErrorTypes.has(type)) return type
  // The Cursor plugin reports `resource_exhausted` as `capacity_limit` to stop host retries.
  if (/insufficient[_ -]quota|quota[_ -](exceeded|exhausted)|usage[_ -]limit|out of usage/i.test(text)) return "provider.quota"
  if (status === 429 || /"status(?:_?code)?"\s*:\s*429\b|rate[-_ ]?limit|too many requests|resource[_ -]exhausted|capacity_limit/i.test(text)) {
    return "provider.rate-limit"
  }
  // Retry-After also occurs on 503. Only accelerate throttling, leaving other retries to OpenCode.
  if (!retry && ["provider.transport", "provider.internal", "provider.timeout", "provider.no-route"].includes(type)) return type
}

/** Whether OpenCode's error names exactly this model, not a longer ID that starts the same. */
function namesModel(message: string | undefined, { providerID, id }: Model): boolean {
  const name = `${providerID}/${id}`
  const at = message?.indexOf(name) ?? -1
  return at >= 0 && /^(?:$|:\s|\.?\s|\.$)/.test(message!.slice(at + name.length))
}

// Published by opencode-subscription-fallback when it is installed.
function accountRotators(): Iterable<(event: RetryEvent) => Promise<boolean>> {
  const shared = (globalThis as { [key: symbol]: unknown })[Symbol.for("eremezov.opencode.account-rotation")]
  return shared instanceof Set ? shared : []
}

function idle(session: Session): boolean {
  return session.time.busy === undefined || Number(session.time.busy) <= Number(session.time.idle)
}

type Directive =
  | { role: string; task: string }
  | { text: string }
  | undefined

function roleDirective(text: string, hasRole: (name: string) => boolean): Directive {
  if (text.startsWith("\\@")) {
    const escaped = /^\\@([A-Za-z0-9-]+)/.exec(text)
    return escaped && hasRole(escaped[1]) ? { text: text.slice(1) } : undefined
  }
  const match = /^@([A-Za-z0-9-]+)(?=\s|$)/.exec(text)
  if (!match || !hasRole(match[1])) return
  return { role: match[1], task: text.slice(match[0].length).replace(/^(?:[ \t]|\r?\n)/, "") }
}

function sessionModelReference(model?: string) {
  if (!model) return
  return parseModel(model.includes("#") ? model : `${model}#`)?.reference
}

const modelKey = (model: Model) => catalogKey(model.providerID, model.id)
const chainIndex = (chain: readonly string[], model: Model) =>
  chain.findIndex((entry) => parseModel(entry)?.key === modelKey(model))

const startsWith = (chain: readonly string[], model: string | undefined) =>
  model !== undefined && sessionModelReference(model)?.toLowerCase() === parseModel(chain[0] ?? "")?.reference.toLowerCase()

/** Provider plugins of a new location fill the model catalog after this plugin has started. */
const catalogSettlesMs = 10_000
const catalogWaitMs = 3_000
/** Fleet sessions idle for longer take an edited role at the end of their next turn. */
const recentMs = 7 * 24 * 60 * 60_000
const chainText = (chain: readonly string[]) => chain.join("\n")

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
  id: "roles",
  async setup(ctx: Context) {
    const startedAt = Date.now()
    const configuredRoles = ctx.options.roles ?? {}
    if (!Object.keys(configuredRoles).length) throw new Error("opencode-roles: configure at least one role")
    const revertDelayMs = ctx.options.fallbackRevertDelayMs
    if (revertDelayMs !== undefined && !isRevertDelay(revertDelayMs)) {
      throw new Error("opencode-roles: fallbackRevertDelayMs must be a non-negative integer")
    }
    const roleSettings = await RoleSettings.load(configuredRoles, ctx.storage, {
      enabled: ctx.options.fallback !== false,
      revert: ctx.options.fallbackRevertPolicy === "never" ? "never" : "cooldown-expiry",
      revertDelayMs,
    })
    const discoveredAgentRoles = await loadAgentRoleAliases(
      agentRoleDirectories(ctx.location.directory),
      new Set(Object.keys(configuredRoles)),
    )
    const agentRoles = new Map(Object.entries({ ...discoveredAgentRoles, ...ctx.options.agentRoles }))
    for (const [agent, role] of agentRoles) {
      if (!roleSettings.has(role)) throw new Error(`opencode-roles: unknown role @${role} for agent ${agent}`)
    }
    const select = await loadSelector()
    if (ctx.agent.transform) {
      const initialModels = new Map<string, Model>()
      for (const [agent, role] of agentRoles) {
        const chain = roleSettings.configuredChain(role)
        const model = chain && await select(ctx, chain, ["first"])
        if (model) initialModels.set(agent, model)
      }
      await ctx.agent.transform((editor) => {
        for (const [agent, model] of initialModels) {
          const configured = editor.get(agent)
          if (configured) configured.model = model
        }
      })
    }
    const active = new Map<string, { model: Model; created: number }>()
    const pending = new Map<string, Failed>()
    const locks = new Map<string, Promise<unknown>>()
    const controller = new AbortController()

    function locked<T>(sessionID: string, task: () => Promise<T>): Promise<T> {
      const previous = locks.get(sessionID) ?? Promise.resolve()
      const next = previous.catch(() => {}).then(task)
      locks.set(sessionID, next)
      void next.finally(() => {
        if (locks.get(sessionID) === next) locks.delete(sessionID)
      }).catch(() => {})
      return next
    }

    async function apply(
      sessionID: string,
      model: Model,
      state: Omit<Selection, "model">,
      keepOneShot = false,
    ) {
      const existing = await ctx.storage.get(sessionID)
      await ctx.session.switchModel({ sessionID, model })
      await ctx.storage.set(sessionID, {
        ...state,
        ...(keepOneShot && existing?.oneShot ? { oneShot: existing.oneShot } : {}),
        model: modelRef(model),
      })
      await roleRpc.events.emit("selectionChanged", { sessionID })
    }

    async function restoreLocked(sessionID: string) {
      const bound = await ctx.storage.get(sessionID)
      const shot = bound?.oneShot
      if (!bound || !shot) return
      const session = await ctx.session.get({ sessionID })
      if (!idle(session)) return
      if (!session.model || modelRef(session.model) !== modelRef(shot.previousModel)) {
        await ctx.session.switchModel({ sessionID, model: shot.previousModel })
      }
      if (shot.previous) await ctx.storage.set(sessionID, shot.previous)
      else await ctx.storage.remove(sessionID)
      await roleRpc.events.emit("selectionChanged", { sessionID })
    }

    async function chooseRole(sessionID: string, role: string, requested?: string) {
      await roleSettings.refresh()
      if (!roleSettings.has(role)) throw new Error("Unknown role: " + role)
      let chain = roleSettings.available(role)
      if (!chain?.length) throw new Error("No available model for @" + role)
      const mode = chain === roleSettings.configuredChain(role) ? "first" : "first-catalog"
      if (requested) {
        if (!chain.includes(requested)) throw new Error(requested + " is not available for @" + role)
        chain = [requested]
      }
      const model = await select(ctx, chain, [mode])
      if (!model) throw new Error("No available model for @" + role)
      return model
    }

    // Right after the start the catalog may still lack the role's first model: a session would begin on a spare.
    async function selectLoaded(chain: readonly string[], [mode, ...blocked]: string[]): Promise<Model | undefined> {
      const deadline = Math.min(Date.now() + catalogWaitMs, startedAt + catalogSettlesMs)
      const wanted = chain.findIndex((entry) => !blocked.includes(parseModel(entry)?.key ?? ""))
      while (true) {
        const model = await select(ctx, chain, [mode, ...blocked])
        if ((model && chainIndex(chain, model) === wanted) || Date.now() >= deadline) return model
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
    }

    // Marks a model the user chose. The role's first model is the role itself, so such a chat keeps following it.
    function chosen(role: string, model: string): Pick<Selection, "chain" | "manual"> {
      const chain = roleSettings.configuredChain(role)
      return chain && startsWith(chain, model) ? { chain: chainText(chain) } : { manual: true }
    }

    // Moves an idle session to its role's edited chain. Returns whether it did, never touching a chosen model.
    async function followLocked(sessionID: string): Promise<boolean> {
      const bound = await ctx.storage.get(sessionID) as Selection | undefined
      if (!bound || bound.role === "off" || bound.manual || bound.oneShot) return false
      const chain = roleSettings.configuredChain(bound.role)
      // A removed role leaves the session on its model until a role is selected or comes back.
      if (!chain || roleSettings.available(bound.role) !== chain) return false
      const text = chainText(chain)
      if (bound.chain === text) return false
      const session = await ctx.session.get({ sessionID })
      // Every location's plugin sees the event; only the session's own one may move it.
      if (session.location && session.location.directory !== ctx.location.directory) return false
      if (bound.chain === undefined) {
        // Bound by an earlier version: it follows the role if it works, or began, on the role's first model.
        if (!startsWith(chain, bound.primary ? modelRef(bound.primary) : bound.model)) return false
        await ctx.storage.set(sessionID, { ...bound, chain: text })
        return false
      }
      if (!idle(session) || !session.model || modelRef(session.model) !== bound.model) return false
      if (bound.agent !== undefined && (bound.agent !== session.agent || agentRoles.get(bound.agent) !== bound.role)) return false
      const now = Date.now()
      const cooldowns = Object.fromEntries(Object.entries(bound.cooldowns ?? {}).filter(([, until]) => until > now))
      const next = await selectLoaded(chain, ["first", ...Object.keys(cooldowns)])
      if (!next) return false
      const [latest, latestBound] = await Promise.all([ctx.session.get({ sessionID }), ctx.storage.get(sessionID)])
      if (!idle(latest) || !latest.model || modelRef(latest.model) !== bound.model
        || JSON.stringify(latestBound) !== JSON.stringify(bound)) return false
      const state = {
        role: bound.role, ...(bound.agent !== undefined ? { agent: bound.agent } : {}), chain: text,
        ...(chainIndex(chain, next) > 0 ? { spareSince: now } : {}), cooldowns,
      }
      if (modelRef(next) === bound.model) await ctx.storage.set(sessionID, { ...state, model: bound.model })
      else await apply(sessionID, next, state)
      return true
    }

    // Fleet mail starts turns without the prompt hook, so its idle sessions are moved as soon as the edit loads.
    // Other chats take it with their next prompt: a switch would only bring old chats to the top of the list.
    async function followFleet() {
      let after: string | undefined
      do {
        const page = await ctx.storage.scan({ prefix: "ses_", ...(after ? { after } : {}) })
        for (const { key, value } of page.entries) {
          if (controller.signal.aborted) return
          const bound = value as Selection | null
          const chain = bound?.role ? roleSettings.configuredChain(bound.role) : undefined
          if (!bound || !chain || bound.manual || bound.chain === chainText(chain)) continue
          try {
            const session = await ctx.session.get({ sessionID: key })
            if (!session.metadata?.fleet || session.location?.directory !== ctx.location.directory
              || Number(session.time.idle ?? 0) < Date.now() - recentMs) continue
            await locked(key, () => followLocked(key))
          } catch {
            // A session deleted in the meantime has nothing to follow.
          }
        }
        after = page.next
      } while (after)
    }

    async function selectRole(sessionID: string, role: string, requested?: string) {
      await roleSettings.refresh()
      if (!roleSettings.has(role)) throw new SelectionError("unknown_role", `Unknown role: ${role}`)
      if (!idle(await ctx.session.get({ sessionID }))) {
        throw new SelectionError("session_busy", "Wait for the current turn before changing role")
      }
      let chain = roleSettings.available(role)
      if (!chain?.length) throw new SelectionError("no_model", `No available model for @${role}`)
      const mode = chain === roleSettings.configuredChain(role) ? "first" : "first-catalog"
      if (requested) {
        if (!chain.includes(requested)) throw new SelectionError("invalid_model", `${requested} is not available for @${role}`)
        chain = [requested]
      }
      const model = await selectLoaded(chain, [mode])
      if (!model) throw new SelectionError("no_model", `No available model for @${role}`)
      if (!idle(await ctx.session.get({ sessionID }))) {
        throw new SelectionError("session_busy", "Wait for the current turn before changing role")
      }
      pending.delete(sessionID)
      await apply(sessionID, model, {
        role, ...(requested ? { manual: true as const } : mode === "first" ? { chain: chainText(chain) } : {}),
        ...(chainIndex(chain, model) > 0 ? { spareSince: Date.now() } : {}),
      })
      return model
    }

    async function sessionInfo(sessionID?: string) {
      if (!sessionID) return
      try {
        const [session, bound] = await Promise.all([
          ctx.session.get({ sessionID }),
          ctx.storage.get(sessionID) as Promise<Selection | undefined>,
        ])
        const model = session.model ? modelRef(session.model) : undefined
        return {
          ...(model ? { model } : {}),
          ...(model && bound?.role && bound.model === model ? { role: bound.role } : {}),
        }
      } catch {
        return
      }
    }

    async function catalog() {
      const { data } = await ctx.model.list()
      return data
        .map((model) => ({
          providerID: model.providerID,
          id: model.id,
          name: model.name ?? model.id,
          enabled: model.enabled,
          status: model.status,
          variants: model.variants,
        }))
        .sort((left, right) => left.providerID.localeCompare(right.providerID) || left.id.localeCompare(right.id))
    }

    async function snapshot(
      sessionID?: string,
      saved?: { notice: string; conflict?: boolean },
      info?: Awaited<ReturnType<typeof sessionInfo>>,
    ) {
      const [roles, models, session] = await Promise.all([
        Promise.resolve(roleSettings.snapshot()),
        catalog(),
        info ? Promise.resolve(info) : sessionInfo(sessionID),
      ])
      return {
        ...roles,
        catalog: models
          .filter((model) => model.enabled && model.status === "active")
          .map(({ providerID, id, name }) => ({ providerID, id, name })),
        ...(session ? { session } : {}),
        ...(saved ? { notice: saved.notice } : {}),
        ...(saved?.conflict ? { conflict: true } : {}),
      }
    }

    function savedNotice(
      action: "order" | "models" | "reset",
      info: Awaited<ReturnType<typeof sessionInfo>>,
      role?: string,
      fallback: readonly string[] = [],
      removed: readonly string[] = [],
    ): { notice: string; conflict?: boolean } {
      const current = info?.model ? ` The current session model ${info.model} was not changed.` : " The current session model was not changed."
      if (action === "reset") return { notice: `Reset to configured role defaults. Configured fallback was not changed.${current}` }
      if (action === "order") return { notice: `Saved role order. Configured fallback was not changed.${current}` }
      const fallbackRefs = new Set(fallback.map((entry) => parseModel(entry)?.reference))
      const removedFromFallback = removed.filter((entry) => fallbackRefs.has(parseModel(entry)?.reference))
      const currentRef = sessionModelReference(info?.model)
      const currentRemoved = currentRef && removed.some((entry) => parseModel(entry)?.reference === currentRef)
      if (removedFromFallback.length || currentRemoved) {
        const details = removedFromFallback.length
          ? `Removed from explicit selection: ${removedFromFallback.join(", ")}. It remains in the configured fallback.`
          : `The current session model ${info?.model} is no longer in the explicit selection.`
        return {
          conflict: true,
          notice: `Saved @${role} availability. ${details}${current}`,
        }
      }
      return { notice: `Saved @${role} availability. Configured fallback was not changed.${current}` }
    }

    // Settings changes affect later explicit selection only. Fallback and automatic agent roles use the configured chain.
    const roleRpc = await ctx.rpc.register(await createRoleSettingsRpc(), {
      overview: async (input) => {
        await roleSettings.refresh()
        return snapshot((input as { sessionID?: string }).sessionID)
      },
      reorder: async (input, context) => {
        const value = input as { order?: string[]; sessionID?: string }
        if (!Array.isArray(value.order)) return context.error("invalid_order", "Role order must be an array", { message: "Role order must be an array" })
        try {
          await roleSettings.reorder(value.order)
        } catch (error) {
          if (error instanceof RoleSettingsError) return context.error(error.code, error.message, { message: error.message })
          throw error
        }
        const info = await sessionInfo(value.sessionID)
        return snapshot(value.sessionID, savedNotice("order", info), info)
      },
      setModels: async (input, context) => {
        const value = input as { role?: string; models?: string[]; expectedModels?: string[]; sessionID?: string }
        if (typeof value.role !== "string" || !Array.isArray(value.models)) {
          return context.error("invalid_models", "Role and models are required", { message: "Role and models are required" })
        }
        const models = await catalog()
        let result
        try {
          result = await roleSettings.setModels(value.role, value.models, models, value.expectedModels)
        } catch (error) {
          if (error instanceof RoleSettingsError) return context.error(error.code, error.message, { message: error.message })
          throw error
        }
        const info = await sessionInfo(value.sessionID)
        const fallback = roleSettings.configuredChain(value.role) ?? []
        return snapshot(value.sessionID, savedNotice("models", info, value.role, fallback, result.removed), info)
      },
      select: async (input, context) => {
        const value = input as { sessionID?: string; role?: string; model?: string }
        if (typeof value.sessionID !== "string" || typeof value.role !== "string") {
          return context.error("unknown_role", "Session and role are required", { message: "Session and role are required" })
        }
        let model
        try {
          model = await selectRole(value.sessionID, value.role, value.model)
        } catch (error) {
          if (error instanceof SelectionError) return context.error(error.code, error.message, { message: error.message })
          throw error
        }
        const info = await sessionInfo(value.sessionID)
        const selected = modelRef(model)
        const chain = roleSettings.configuredChain(value.role) ?? []
        const outsideFallback = roleSettings.fallbackEnabled()
          && !chain.some((entry) => parseModel(entry)?.key === catalogKey(model.providerID, model.id))
        const notice = `Selected @${value.role}: ${selected}.`
        return snapshot(value.sessionID, outsideFallback
          ? { notice: `${notice} Configured fallback cannot continue from this model.`, conflict: true }
          : { notice }, info)
      },
      reset: async (input) => {
        const value = input as { sessionID?: string }
        await roleSettings.refresh()
        const info = await sessionInfo(value.sessionID)
        const currentRef = sessionModelReference(info?.model)
        const affected = currentRef && roleSettings.snapshot().roles.filter(({ name, models, fallback }) =>
          (!info?.role || info.role === name)
          && models.some((entry) => parseModel(entry)?.reference === currentRef)
          && !fallback.some((entry) => parseModel(entry)?.reference === currentRef))
        await roleSettings.reset()
        if (affected && affected.length) {
          const roles = affected.map(({ name }) => `@${name}`).join(", ")
          return snapshot(value.sessionID, {
            notice: `Reset to configured role defaults. The current model ${info?.model} is no longer in explicit selection for ${roles}. The session model was not changed.`,
            conflict: true,
          }, info)
        }
        return snapshot(value.sessionID, savedNotice("reset", info), info)
      },
      setFallback: async (input, context) => {
        const value = input as { enabled?: boolean; revert?: string; revertDelayMs?: number; sessionID?: string }
        if (typeof value.enabled !== "boolean" || (value.revert !== "cooldown-expiry" && value.revert !== "never")
          || (value.revertDelayMs !== undefined && !isRevertDelay(value.revertDelayMs))) {
          return context.error("invalid_fallback", "Fallback settings are invalid", { message: "Fallback settings are invalid" })
        }
        await roleSettings.setFallback({ enabled: value.enabled, revert: value.revert, revertDelayMs: value.revertDelayMs })
        const info = await sessionInfo(value.sessionID)
        return snapshot(value.sessionID, {
          notice: "Saved fallback settings. The current session model was not changed.",
        }, info)
      },
    })

    await ctx.command.transform((editor) => editor.add({
      name: "role",
      description: `Select model role for this session: ${roleSettings.names().join(", ")}; off disables fallback`,
      async execute({ sessionID, prompt }) {
        const role = (prompt.text ?? "").trim().replace(/^@/, "")
        if (role === "off") {
          pending.delete(sessionID)
          await ctx.storage.set(sessionID, { role })
          await roleRpc.events.emit("selectionChanged", { sessionID })
          return
        }
        try {
          await selectRole(sessionID, role)
        } catch (error) {
          if (error instanceof SelectionError && error.code === "unknown_role") {
            throw new Error(`Usage: /role <${[...roleSettings.names(), "off"].join(" | ")}>`)
          }
          if (error instanceof SelectionError) throw new Error(error.message)
          throw error
        }
      },
    }))

    async function promptHook(event: PromptEvent) {
      const sessionID = event.sessionID
      const directive = roleDirective(event.prompt?.text ?? "", (name) => roleSettings.has(name))
      const existing = await ctx.storage.get(sessionID)
      if (existing?.oneShot) {
        const session = await ctx.session.get({ sessionID })
        if (idle(session)) await restoreLocked(sessionID)
      }
      if (directive && "role" in directive) {
        const task = directive.task
        if (!task.trim()) {
          throw new Error("Missing task after @" + directive.role + ". Use /role " + directive.role + " to switch persistently.")
        }
        const model = await chooseRole(sessionID, directive.role)
        if (!model) throw new Error("No available model for @" + directive.role)
        const current = await ctx.session.get({ sessionID })
        const agentID = current.agent ?? "build"
        const previousModel = current.model ?? (await ctx.agent.get({ agentID })).data.model
        if (!previousModel) throw new Error("Cannot read the current model for @" + directive.role)
        const previous = await ctx.storage.get(sessionID)
        const marker: OneShot = {
          previous: previous ?? null,
          previousModel: { ...previousModel },
          role: directive.role,
        }
        await ctx.storage.set(sessionID, { role: directive.role, model: modelRef(model), oneShot: marker })
        try {
          await ctx.session.switchModel({ sessionID, model })
        } catch (error) {
          if (marker.previous) await ctx.storage.set(sessionID, marker.previous)
          else await ctx.storage.remove(sessionID)
          throw error
        }
        event.prompt.text = task
        pending.delete(sessionID)
        return
      }
      if (directive && "text" in directive) event.prompt.text = directive.text

      // A desktop model choice may be identical to the agent default. Keep the
      // chosen model while it works, but keep or bind its role so a limit can
      // move the session to the next model instead of disabling fallback.
      const selected = event.metadata?.model as { providerID?: string; modelID?: string; variant?: string } | undefined
      if (selected?.providerID && selected.modelID) {
        const session = await ctx.session.get({ sessionID })
        const current = session.model
        if (!session.parentID && current && current.providerID === selected.providerID
          && current.id === selected.modelID && (!selected.variant || (current.variant ?? "default") === selected.variant)) {
          const bound = await ctx.storage.get(sessionID) as Selection | undefined
          pending.delete(sessionID)
          if (bound?.role === "off") return
          const automaticRole = session.agent ? agentRoles.get(session.agent) : undefined
          const stale = bound?.agent !== undefined && (bound.agent !== session.agent || bound.role !== automaticRole)
          const previous = stale ? undefined : bound
          const role = previous?.role ?? automaticRole ?? (roleSettings.has("default") ? "default" : undefined)
          if (role) {
            const roleAgent = previous?.agent ?? (automaticRole === role ? session.agent : undefined)
            const model = modelRef(current)
            const changed = !previous || previous.role !== role || previous.model !== model
              || previous.agent !== roleAgent || previous.primary !== undefined || previous.fallbackAt !== undefined || previous.spareSince !== undefined || previous.oneShot !== undefined
            if (changed) {
              await ctx.storage.set(sessionID, {
                role,
                ...(roleAgent !== undefined ? { agent: roleAgent } : {}),
                ...(previous?.cooldowns ? { cooldowns: previous.cooldowns } : {}),
                ...chosen(role, model),
                model,
              })
              await roleRpc.events.emit("selectionChanged", { sessionID })
            }
          }
          return
        }
      }
      const failure = pending.get(sessionID)
      pending.delete(sessionID)
      if (!failure && await followLocked(sessionID)) return
      await fallbackLocked(sessionID, failure, true)
    }

    // Returns false when the decision must wait for the next user prompt.
    async function fallbackLocked(sessionID: string, failure: Failed | undefined, prompt: boolean, retry?: RetryEvent): Promise<boolean> {
      try {
        if (retry) await roleSettings.refresh()
        let bound = await ctx.storage.get(sessionID) as Selection | undefined
        if (bound?.role === "off") return true
        const fallback = roleSettings.fallbackEnabled()
        const returns = !retry && fallback && roleSettings.fallbackRevert() !== "never"
        let revert = returns ? bound?.primary : undefined
        let climbs = returns && bound?.spareSince !== undefined
        if (!agentRoles.size && !failure && !revert && !climbs) return true

        const session = await ctx.session.get({ sessionID })
        if (!retry && !idle(session)) return false
        const currentModel = session.model && modelRef(session.model)
        if (retry?.agent && session.agent && retry.agent !== session.agent) return true
        const agent = session.agent ?? retry?.agent
        const automaticRole = agent && agentRoles.get(agent)
        // A manually switched model still keeps its role chain for a later limit.
        if (bound && currentModel && bound.model !== currentModel) {
          const synced: Selection = {
            role: bound.role,
            ...(bound.agent !== undefined ? { agent: bound.agent } : {}),
            ...(bound.cooldowns ? { cooldowns: bound.cooldowns } : {}),
            ...chosen(bound.role, currentModel),
            model: currentModel,
          }
          await ctx.storage.set(sessionID, synced)
          bound = synced
          revert = undefined
          climbs = false
          await roleRpc.events.emit("selectionChanged", { sessionID })
        }
        async function unchanged() {
          const [latest, latestBound] = await Promise.all([ctx.session.get({ sessionID }), ctx.storage.get(sessionID)])
          return (retry !== undefined || idle(latest)) && latest.time.idle?.valueOf() === session.time.idle?.valueOf()
            && latest.agent === session.agent
            && (latest.model && modelRef(latest.model)) === currentModel
            && JSON.stringify(latestBound) === JSON.stringify(bound)
        }

        const agentChanged = bound?.agent !== undefined && (bound.agent !== agent || bound.role !== automaticRole)
        // A subagent can reach retry before its first user prompt.
        if (retry && agentChanged) return true
        // A failed turn needs another model whether or not a user ever wrote here. The rest waits for a prompt.
        const failedTurn = !prompt && failure !== undefined
        if (!retry && !prompt && (agentChanged || (!failedTurn && agent && automaticRole && !bound))) return false
        if (agent && automaticRole && (!bound || agentChanged)) {
          if (currentModel !== undefined && currentModel !== bound?.model) {
            // An explicitly chosen model wins over the model configured in the agent's frontmatter,
            // but keeps the role fallback instead of disabling it.
            const configured = (await ctx.agent.get({ agentID: agent })).data.model
            if (configured && modelRef(configured) !== currentModel) {
              const synced: Selection = { role: automaticRole, agent, ...chosen(automaticRole, currentModel), model: currentModel }
              await ctx.storage.set(sessionID, synced)
              bound = synced
              await roleRpc.events.emit("selectionChanged", { sessionID })
              if (!retry && !failedTurn) return true
            }
          }
          if (!retry && !failedTurn) {
            const chain = roleSettings.configuredChain(automaticRole)!
            const next = await select(ctx, chain, ["first"])
            if (next && await unchanged()) {
              await apply(sessionID, next, {
                role: automaticRole, agent, chain: chainText(chain), ...(chainIndex(chain, next) > 0 ? { spareSince: Date.now() } : {}),
              })
            }
            return true
          }
        }
        if (agentChanged) {
          if (await unchanged()) {
            await ctx.storage.remove(sessionID)
            await roleRpc.events.emit("selectionChanged", { sessionID })
          }
          return true
        }
        if (!fallback || (!failure && !revert && !climbs) || (bound && bound.model !== currentModel)) return true
        if (failedTurn && !retry && session.outcome !== "failed") return false
        // Check the failed attempt before considering a return to the primary.
        if (failure && session.model && (session.model.providerID !== failure.model.providerID || session.model.id !== failure.model.id
          || (session.model.variant && session.model.variant !== "default" && session.model.variant !== failure.model.variant))) return true
        const now = Date.now()
        const cooldowns = Object.fromEntries(Object.entries(bound?.cooldowns ?? {}).filter(([, until]) => until > now))
        const role = bound?.role ?? automaticRole ?? "default"
        const roleAgent = bound ? bound.agent : automaticRole ? agent : undefined
        const attempt = retry || session.outcome === "failed" ? failure : undefined
        if (attempt) {
          const key = `${attempt.model.providerID}/${attempt.model.id}`
          cooldowns[key] = Math.max(cooldowns[key] ?? 0, attempt.failedAt + cooldownMs(attempt))
        }
        let primary = bound?.primary
        let fallbackAt = bound?.fallbackAt
        let spareSince = bound?.spareSince
        let next: Model | undefined
        async function recovered() {
          if (!revert || cooldowns[`${revert.providerID}/${revert.id}`]) return
          const { data } = await ctx.model.list()
          if (data.some((model) => model.enabled && model.status === "active"
            && model.providerID === revert.providerID && model.id === revert.id
            && (!revert.variant || revert.variant === "default" || model.variants.some(({ id }) => id === revert.variant)))) {
            return revert
          }
        }
        if (now >= (fallbackAt ?? 0) + roleSettings.fallbackRevertDelayMs()) {
          next = await recovered()
          if (next) {
            primary = undefined
            spareSince = undefined
          }
        }
        // The original model can be away for days while a better spare than the current one is back within a minute.
        if (!next && !attempt && climbs && session.model && now >= spareSince! + roleSettings.fallbackRevertDelayMs()) {
          const chain = roleSettings.configuredChain(role)
          // A list changed in the settings panel is an explicit choice of models; the configured chain does not apply.
          if (chain && roleSettings.available(role) === chain) {
            // Only the way back to the original model leads past it.
            const spares = primary ? chain.slice(chainIndex(chain, primary) + 1) : chain
            const better = await select(ctx, spares, ["first", ...Object.keys(cooldowns)])
            if (better && chainIndex(chain, better) < chainIndex(chain, session.model)) {
              next = better
              spareSince = primary || chainIndex(chain, better) > 0 ? now : undefined
            }
          }
        }
        if (!next && attempt) {
          const failed = attempt.model
          const chain = roleSettings.configuredChain(role)
          if (!chain) return true
          const inChain = chain.some((entry) => parseModel(entry)?.key === catalogKey(failed.providerID, failed.id))
          next = await select(ctx, chain, [
            bound ? (inChain ? "next" : "first") : "next-default", modelRef(failed), attempt.error, ...Object.keys(cooldowns),
          ])
          if (next) {
            spareSince = attempt.failedAt
            if (!primary) {
              primary = failed
              fallbackAt = attempt.failedAt
            }
          } else if ((next = await recovered())) {
            // With no backup left, the delay must not keep the session on a failing model.
            primary = undefined
            spareSince = undefined
          } else if (attempt.error === "provider.no-route"
            && (next = await select(ctx, chain, ["first", modelRef(failed), ...Object.keys(cooldowns)]))) {
            // An unavailable model answers nothing at all: any model of the chain that is not cooling down is better.
            primary ??= failed
            fallbackAt ??= attempt.failedAt
            spareSince = attempt.failedAt
          } else {
            // Keep the final cooldown across a later return to the primary, without binding a new role.
            if (bound && cooldowns[`${failed.providerID}/${failed.id}`] > now && await unchanged()) {
              await ctx.storage.set(sessionID, { ...bound, cooldowns })
            }
            return true
          }
        }
        if (!next) return true
        if (await unchanged()) {
          await apply(sessionID, next, {
            role, ...(roleAgent ? { agent: roleAgent } : {}),
            ...(bound?.chain !== undefined ? { chain: bound.chain } : {}), ...(bound?.manual ? { manual: true as const } : {}),
            ...(primary ? { primary, fallbackAt } : {}),
            ...(spareSince !== undefined ? { spareSince } : {}), cooldowns,
          }, true)
          if (retry) retry.decision = { retry: true, delay: 0 }
        }
        return true
      } catch (error) {
        console.warn("opencode-roles: fallback skipped", error instanceof Error ? error.message : error)
        return false
      }
    }

    // OpenCode resolves the model before it starts a step. A model that has left the catalog fails the turn
    // with neither a step nor a retry, so the failed model is the one the session still has.
    async function unavailableModel(sessionID: string, error: ErrorInfo): Promise<Model | undefined> {
      if (error.type !== "provider.no-route") return
      const session = await ctx.session.get({ sessionID })
      // Every location's plugin sees the event; only the session's own one may move it.
      if (session.location?.directory !== ctx.location.directory) return
      return session.model && namesModel(error.message, session.model) ? session.model : undefined
    }

    await ctx.session.hook("retry", async (event: RetryEvent) => {
      const error = fallbackError(event.error, true)
      if (!error) return
      // Account rotation goes before a model change, whichever plugin's retry hook runs first.
      for (const rotate of accountRotators()) {
        if (await rotate(event).catch(() => false)) return
      }
      await locked(event.sessionID, async () => {
        const failedAt = Date.now()
        await fallbackLocked(event.sessionID, {
          model: event.model, error, failedAt, retryAfterMs: longerDelay(event.error, failedAt),
        }, false, event)
      })
    })
    await ctx.session.hook("prompt", (event) => locked(event.sessionID, () => promptHook(event)))

    void (async () => {
      for await (const event of ctx.event.subscribe({ types: eventTypes, signal: controller.signal })) {
        // One event that cannot be handled must not end fallback for all later events.
        try {
          const { sessionID, model, error } = event.data
          const step = active.get(sessionID)
          if (event.type === "session.step.started") {
            if (model && event.location?.directory === ctx.location.directory && (!step || event.created >= step.created)) {
              active.set(sessionID, { model, created: event.created })
              pending.delete(sessionID)
            }
            continue
          }
          // Reject a late failure before it clears account routing, restores a one-shot or consumes a newer step.
          if (event.type === "session.execution.failed" && step && (
            event.created < step.created || (model && modelRef(model) !== modelRef(step.model))
          )) continue
          active.delete(sessionID)
          pending.delete(sessionID)
          if (event.type === "session.execution.succeeded" || event.type === "session.execution.failed"
            || event.type === "session.execution.interrupted") {
            const bound = await ctx.storage.get(sessionID)
            if (bound?.oneShot) {
              await locked(sessionID, () => restoreLocked(sessionID))
              continue
            }
          }
          // An edit of the role made during the turn waited for its end.
          if ((event.type === "session.execution.succeeded" || event.type === "session.execution.interrupted")
            && await locked(sessionID, () => followLocked(sessionID))) continue
          if (!roleSettings.fallbackEnabled()) continue
          // The prompt hook never runs for synthetic inputs, so a session that only gets those would stay on
          // the backup for good. The end of a turn is the one moment to return it to its primary model.
          if (event.type === "session.execution.succeeded") {
            const bound = await ctx.storage.get(sessionID) as Selection | undefined
            if (bound?.primary || bound?.spareSince !== undefined) await locked(sessionID, () => fallbackLocked(sessionID, undefined, false))
            continue
          }
          if (event.type === "session.execution.failed" && error) {
            const type = fallbackError(error, false)
            const failed = type && (step?.model ?? await unavailableModel(sessionID, error))
            if (!type || !failed) continue
            const failure = { model: failed, error: type, failedAt: event.created, retryAfterMs: longerDelay(error, event.created) }
            pending.set(sessionID, failure)
            // OpenCode runs the prompt hook only for user prompts. Synthetic inputs from plugins and goals
            // start the next turn without it, so leave the failed model before that turn starts.
            void locked(sessionID, async () => {
              if (pending.get(sessionID) === failure && await fallbackLocked(sessionID, failure, false)
                && pending.get(sessionID) === failure) pending.delete(sessionID)
            }).catch((error) => {
              console.warn("opencode-roles: fallback skipped", error instanceof Error ? error.message : error)
            })
          }
          if (event.type === "session.deleted") await ctx.storage.remove(sessionID)
        } catch (error) {
          console.warn("opencode-roles: event skipped", event.type, error instanceof Error ? error.message : error)
        }
      }
    })().catch((error) => {
      if (!controller.signal.aborted) console.warn("opencode-roles: event subscription stopped", error)
    })
    void followFleet().catch((error) => {
      if (!controller.signal.aborted) console.warn("opencode-roles: edited roles not applied to idle sessions", error)
    })
    return () => controller.abort()
  },
}

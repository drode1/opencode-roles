interface Model {
  providerID: string
  id: string
  variant?: string
}

interface RoutedRequest {
  sessionID: string
  model: Model
  kind: string
}

interface Account {
  id: string
  label: string
  type: string
  method?: string
  status?: { status: string }
}

interface Credential {
  type: string
  methodID?: string
  access?: string
  expires?: number
  metadata?: Record<string, unknown>
}

interface Hooks {
  "http.request": RoutedRequest & { request: Request }
  "http.response": RoutedRequest & { request: Request; response: Response }
  "experimental.ws.handshake": RoutedRequest & { url: string; headers: Record<string, string> }
  "experimental.ws.receive": RoutedRequest & { frame: string }
  retry: {
    sessionID: string
    model: Model
    error: { type: string; message?: string; status?: number; retryAfterMs?: number }
    decision: { retry: false } | { retry: true; delay: number }
  }
}

export interface CodexRoutingContext {
  session: {
    hook<K extends keyof Hooks>(name: K, callback: (input: Hooks[K]) => void | Promise<void>, options: { providerID: string }): Promise<unknown>
  }
  integration: {
    get(input: { integrationID: string }): Promise<{ data: { connections: readonly Account[] } }>
    connection: { resolve(connection: Account): Promise<Credential | undefined> }
  }
}

const quotaErrors = new Set(["provider.quota", "provider.chatgpt-limit", "provider.chatgpt-workspace-limit"])
const quotaCodes = new Set(["usage_limit_reached", "rate_limit_exceeded", "insufficient_quota"])
const headers = ["authorization", "chatgpt-account-id"] as const

function codexEndpoint(value: string, protocol: "https:" | "wss:"): boolean {
  try {
    const url = new URL(value)
    return url.origin === `${protocol}//chatgpt.com` && !url.username && !url.password
      && url.pathname === "/backend-api/codex/responses"
  } catch {
    return false
  }
}

function primary(event: RoutedRequest): boolean {
  return event.kind === "primary" && event.model.providerID === "openai"
}

function accountID(value: Credential): string | undefined {
  let id = value.metadata?.accountId ?? value.metadata?.accountID
  try {
    const claims = JSON.parse(Buffer.from(value.access?.split(".")[1] ?? "", "base64url").toString())
    id = claims["https://api.openai.com/auth"]?.chatgpt_account_id ?? id
  } catch {
    // Older stored credentials may carry the workspace ID only in metadata.
  }
  return typeof id === "string" && /^[a-zA-Z0-9_-]+$/.test(id) ? id : undefined
}

function sameModel(a: Model, b: Model): boolean {
  return a.providerID === b.providerID && a.id === b.id && (a.variant ?? "default") === (b.variant ?? "default")
}

function blockKey(account: string, model: Model): string {
  return `${account}:${model.id.endsWith("-spark") ? "spark" : "chat"}`
}

type Transport = "http" | "ws"
type AccountFailure = "quota" | "model"

interface ChosenAccount {
  connection: string
  authorization: string
  account: string
  position: number
  expires: number
}

interface Attempt {
  id: string
  position: number
  transport: Transport
  failure?: AccountFailure
}

interface Route {
  model: Model
  tried: Set<string>
  attempt?: Attempt
  next?: ChosenAccount
  overlapping: boolean
}

function unsupportedAccountModelMessage(message: unknown, model: Model): boolean {
  return typeof message === "string"
    && message.trim().replace(/\.$/, "") === `The '${model.id}' model is not supported when using Codex with a ChatGPT account`
}

function unsupportedAccountModel(error: { code?: unknown; message?: unknown } | undefined, model: Model): boolean {
  return error?.code === "model_not_found" && unsupportedAccountModelMessage(error.message, model)
}

function websocketFailure(frame: string, model: Model): AccountFailure | undefined {
  try {
    const event = JSON.parse(frame)
    if (event.type !== "error" && event.type !== "response.failed") return
    const error = event.error ?? event.response?.error
    if (event.status === 429 || event.status_code === 429 || quotaCodes.has(error?.code) || quotaCodes.has(error?.type))
      return "quota"
    if (unsupportedAccountModel(error, model)) return "model"
  } catch {
    // Ignore frames that do not contain a JSON error.
  }
}

export async function setupCodexAccounts(ctx: CodexRoutingContext, order: readonly string[]) {
  const priority = [...new Set(order.map((label) => label.trim().toLowerCase()).filter(Boolean))]
  const blocks = new Map<string, number>()
  const routes = new Map<string, Route>()
  const httpAttempts = new WeakMap<Request, Attempt>()
  const options = { providerID: "openai" }

  async function choose(model: Model, tried: ReadonlySet<string>, start = 0): Promise<ChosenAccount | undefined> {
    const now = Date.now()
    for (const [key, until] of blocks) if (until <= now) blocks.delete(key)
    const integration = await ctx.integration.get({ integrationID: "openai" }).catch(() => undefined)
    const accounts = integration?.data.connections.filter((entry) =>
      entry.type === "credential" && entry.method === "oauth" && entry.status?.status !== "needs_auth") ?? []

    for (let position = start; position < priority.length; position++) {
      const label = priority[position]
      const exact = accounts.filter((entry) => entry.label.trim().toLowerCase() === label)
      const matches = exact.length ? exact : accounts.filter((entry) =>
        entry.label.trim().toLowerCase().startsWith(`${label}@`))
      // Do not guess when more than one workspace matches a label.
      if (matches.length !== 1) continue
      const account = matches[0]
      if (tried.has(account.id)) continue
      const key = blockKey(account.id, model)
      if (blocks.has(key)) continue
      const credential = await ctx.integration.connection.resolve(account).catch(() => undefined)
      if (credential?.type !== "oauth" || !credential.access || !credential.expires || credential.expires <= Date.now()
        || (credential.methodID !== "chatgpt-browser" && credential.methodID !== "chatgpt-headless")) continue
      const id = accountID(credential)
      if (id && !blocks.has(key))
        return { connection: account.id, authorization: `Bearer ${credential.access}`, account: id, position, expires: credential.expires }
    }
  }

  async function assign(event: RoutedRequest, transport: Transport, apply: (chosen: ChosenAccount, attempt: Attempt) => void) {
    const previous = routes.get(event.sessionID)
    const continuation = previous?.next && sameModel(previous.model, event.model) ? previous : undefined
    const route: Route = {
      model: { ...event.model },
      tried: continuation?.tried ?? new Set(),
      overlapping: !!previous?.overlapping || (!!previous && !continuation),
    }
    routes.set(event.sessionID, route)
    let chosen = continuation?.next ?? await choose(route.model, route.tried)
    // A selected credential can expire or enter cooldown before dispatch.
    while (chosen) {
      const now = Date.now()
      const blockedUntil = blocks.get(blockKey(chosen.connection, route.model)) ?? 0
      if (chosen.expires > now && blockedUntil <= now) break
      chosen = await choose(route.model, route.tried, chosen.position + 1)
    }
    if (routes.get(event.sessionID) !== route) return
    if (!chosen) {
      routes.delete(event.sessionID)
      if (continuation) throw new Error(`No eligible configured Codex accounts remain for ${route.model.id}`)
      return
    }
    route.tried.add(chosen.connection)
    const attempt: Attempt = { id: chosen.connection, position: chosen.position, transport }
    route.attempt = attempt
    apply(chosen, attempt)
  }

  function currentAttempt(event: RoutedRequest, transport: Transport) {
    const route = routes.get(event.sessionID)
    if (route?.attempt?.transport === transport && sameModel(route.model, event.model)) return route.attempt
  }

  await ctx.session.hook("http.request", async (event) => {
    if (!primary(event)) return
    if (!codexEndpoint(event.request.url, "https:")) {
      routes.delete(event.sessionID)
      return
    }
    await assign(event, "http", (chosen, attempt) => {
      event.request.headers.set(headers[0], chosen.authorization)
      event.request.headers.set(headers[1], chosen.account)
      httpAttempts.set(event.request, attempt)
    })
  }, options)
  await ctx.session.hook("http.response", async (event) => {
    if (!primary(event) || !codexEndpoint(event.request.url, "https:")) return
    const attempt = httpAttempts.get(event.request)
    httpAttempts.delete(event.request)
    if (!attempt || attempt !== currentAttempt(event, "http")) return
    const { status } = event.response
    if (status === 429) {
      attempt.failure = "quota"
      return
    }
    if (status < 400) {
      if (!routes.get(event.sessionID)?.overlapping) routes.delete(event.sessionID)
      return
    }
    if (status >= 500) return
    try {
      const body = await event.response.clone().json()
      if (attempt === currentAttempt(event, "http") && attempt.failure !== "quota"
        && unsupportedAccountModel(body?.error ?? body, event.model)) attempt.failure = "model"
    } catch {
      // Leave unreadable error responses to OpenCode.
    }
  }, options)
  await ctx.session.hook("experimental.ws.handshake", async (event) => {
    if (!primary(event)) return
    if (!codexEndpoint(event.url, "wss:")) {
      routes.delete(event.sessionID)
      return
    }
    await assign(event, "ws", (chosen) => {
      for (const name of Object.keys(event.headers)) {
        if (headers.some((header) => header === name.toLowerCase())) delete event.headers[name]
      }
      event.headers[headers[0]] = chosen.authorization
      event.headers[headers[1]] = chosen.account
    })
  }, options)
  await ctx.session.hook("experimental.ws.receive", (event) => {
    if (!primary(event)) return
    const attempt = currentAttempt(event, "ws")
    if (!attempt || attempt.failure === "quota") return
    const failure = websocketFailure(event.frame, event.model)
    if (failure) attempt.failure = failure
  }, options)
  await ctx.session.hook("retry", async (event) => {
    const route = routes.get(event.sessionID)
    const attempt = route?.attempt
    if (!route || !attempt?.failure || !sameModel(route.model, event.model)) return
    // The retry event has no request ID. Two failures of the same kind can look identical.
    if (attempt.failure === "model" && (route.overlapping || !unsupportedAccountModelMessage(event.error.message, event.model))) return
    if (attempt.failure === "quota") {
      const quota = quotaErrors.has(event.error.type)
      if (!quota && event.error.type !== "provider.rate-limit" && event.error.status !== 429) return
      const after = event.error.retryAfterMs
      const duration = after && Number.isFinite(after) && after > 0 ? after : quota ? 30 * 60_000 : 30_000
      const key = blockKey(attempt.id, event.model)
      blocks.set(key, Math.max(blocks.get(key) ?? 0, Date.now() + duration))
    }
    route.attempt = undefined
    // Keep the selection for the next request so the retry cannot fall through to native credentials.
    const next = await choose(route.model, route.tried, attempt.position + 1)
    if (routes.get(event.sessionID) !== route) return
    if (next) route.next = next
    else routes.delete(event.sessionID)
    event.decision = next ? { retry: true, delay: 0 } : { retry: false }
  }, options)

  return (sessionID: string) => { routes.delete(sessionID) }
}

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
    error: { type: string; status?: number; retryAfterMs?: number }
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

function websocketLimit(frame: string): boolean {
  try {
    const event = JSON.parse(frame)
    if (event.type !== "error" && event.type !== "response.failed") return false
    const error = event.error ?? event.response?.error
    return event.status === 429 || event.status_code === 429 || quotaCodes.has(error?.code) || quotaCodes.has(error?.type)
  } catch {
    return false
  }
}

export async function setupCodexAccounts(ctx: CodexRoutingContext, order: readonly string[]) {
  const priority = [...new Set(order.map((label) => label.trim().toLowerCase()).filter(Boolean))]
  const blocks = new Map<string, number>()
  const attempts = new Map<string, { model: Model; id: string; transport: "http" | "ws"; limited: boolean }>()
  const options = { providerID: "openai" }

  async function choose(model: Model) {
    const now = Date.now()
    for (const [key, until] of blocks) if (until <= now) blocks.delete(key)
    const integration = await ctx.integration.get({ integrationID: "openai" }).catch(() => undefined)
    const accounts = integration?.data.connections.filter((entry) =>
      entry.type === "credential" && entry.method === "oauth" && entry.status?.status !== "needs_auth") ?? []

    for (const label of priority) {
      const exact = accounts.filter((entry) => entry.label.trim().toLowerCase() === label)
      const matches = exact.length ? exact : accounts.filter((entry) =>
        entry.label.trim().toLowerCase().startsWith(`${label}@`))
      // Do not guess when more than one workspace matches a label.
      if (matches.length !== 1) continue
      const account = matches[0]
      const key = blockKey(account.id, model)
      if (blocks.has(key)) continue
      const credential = await ctx.integration.connection.resolve(account).catch(() => undefined)
      if (credential?.type !== "oauth" || !credential.access || !credential.expires || credential.expires <= Date.now()
        || (credential.methodID !== "chatgpt-browser" && credential.methodID !== "chatgpt-headless")) continue
      const id = accountID(credential)
      if (id && !blocks.has(key)) return { connection: account.id, authorization: `Bearer ${credential.access}`, account: id }
    }
  }

  async function assign(event: RoutedRequest, transport: "http" | "ws") {
    attempts.delete(event.sessionID)
    const chosen = await choose(event.model)
    if (chosen) attempts.set(event.sessionID, { model: event.model, id: chosen.connection, transport, limited: false })
    return chosen
  }

  function observeLimit(event: RoutedRequest, transport: "http" | "ws") {
    const attempt = attempts.get(event.sessionID)
    if (attempt?.transport === transport && sameModel(attempt.model, event.model)) attempt.limited = true
  }

  await ctx.session.hook("http.request", async (event) => {
    if (!primary(event)) return
    if (!codexEndpoint(event.request.url, "https:")) {
      attempts.delete(event.sessionID)
      return
    }
    const chosen = await assign(event, "http")
    if (!chosen) return
    event.request.headers.set(headers[0], chosen.authorization)
    event.request.headers.set(headers[1], chosen.account)
  }, options)
  await ctx.session.hook("http.response", (event) => {
    if (primary(event) && event.response.status === 429 && codexEndpoint(event.request.url, "https:"))
      observeLimit(event, "http")
  }, options)
  await ctx.session.hook("experimental.ws.handshake", async (event) => {
    if (!primary(event)) return
    if (!codexEndpoint(event.url, "wss:")) {
      attempts.delete(event.sessionID)
      return
    }
    const chosen = await assign(event, "ws")
    if (!chosen) return
    for (const name of Object.keys(event.headers)) {
      if (headers.some((header) => header === name.toLowerCase())) delete event.headers[name]
    }
    event.headers[headers[0]] = chosen.authorization
    event.headers[headers[1]] = chosen.account
  }, options)
  await ctx.session.hook("experimental.ws.receive", (event) => {
    if (primary(event) && websocketLimit(event.frame)) observeLimit(event, "ws")
  }, options)
  await ctx.session.hook("retry", async (event) => {
    const attempt = attempts.get(event.sessionID)
    if (!attempt?.limited || !sameModel(attempt.model, event.model)) return
    const quota = quotaErrors.has(event.error.type)
    if (!quota && event.error.type !== "provider.rate-limit" && event.error.status !== 429) return
    attempts.delete(event.sessionID)
    const after = event.error.retryAfterMs
    const duration = after && Number.isFinite(after) && after > 0 ? after : quota ? 30 * 60_000 : 30_000
    const key = blockKey(attempt.id, event.model)
    blocks.set(key, Math.max(blocks.get(key) ?? 0, Date.now() + duration))
    event.decision = await choose(event.model) ? { retry: true, delay: 0 } : { retry: false }
  }, options)

  return (sessionID: string) => { attempts.delete(sessionID) }
}

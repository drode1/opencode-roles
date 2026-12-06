import assert from "node:assert/strict"
import plugin from "../dist/server.js"

function memoryStorage(values = new Map()) {
  return {
    values,
    get: async (key) => values.get(key),
    set: async (key, value) => { values.set(key, value) },
    remove: async (key) => { values.delete(key) },
  }
}

const rpcContext = { signal: new AbortController().signal, error: (type, message, data) => ({ type, message, data }) }
const rpcRegistration = { events: { emit: async () => {} } }

let runRole
let model
await plugin.setup({
  options: { fallback: false, roles: { review: ["missing/model:high", "cursor/model:high"] } },
  command: { transform: (register) => register({ add: (command) => { runRole = command.execute } }) },
  model: { list: async () => ({ data: [{
    providerID: "cursor", id: "model", enabled: true, status: "active", variants: [{ id: "High" }],
  }] }) },
  event: { async *subscribe() {} },
  session: {
    hook: () => {},
    get: async () => ({ time: {} }),
    switchModel: async (selection) => { model = selection.model },
  },
  storage: memoryStorage(),
  rpc: { register: async () => rpcRegistration },
})
await runRole({ sessionID: "ses_package", prompt: { text: "review" } })
assert.deepEqual(model, { providerID: "cursor", id: "model", variant: "High" })
console.log("Packaged OpenCode plugin selected the available model and its exact variant")

const primary = { providerID: "cursor", id: "primary", variant: "high" }
const backup = { providerID: "other", id: "backup" }
const manual = { providerID: "other", id: "manual" }
const sessions = new Map([
  ["fresh", { agent: "reviewer", model: primary, time: {} }],
  ["override", { agent: "reviewer", model: manual, time: {} }],
])
const states = new Map()
let prompt
await plugin.setup({
  options: {
    fallback: false,
    roles: { review: ["missing/model:high", "other/backup:auto", "cursor/primary:high"] },
    agentRoles: { reviewer: "review" },
  },
  command: { transform: () => {} },
  agent: { get: async () => ({ data: { model: primary } }) },
  model: { list: async () => ({ data: [primary, backup, manual].map((ref) => ({
    ...ref, enabled: true, status: "active", variants: [{ id: "high" }],
  })) }) },
  storage: memoryStorage(states),
  rpc: { register: async () => rpcRegistration },
  event: { async *subscribe() {} },
  session: {
    hook: (_, callback) => { prompt = callback },
    get: async ({ sessionID }) => sessions.get(sessionID),
    switchModel: async ({ sessionID, model }) => { sessions.get(sessionID).model = model },
  },
})
await prompt({ sessionID: "fresh" })
await prompt({ sessionID: "override" })
assert.deepEqual(sessions.get("fresh").model, backup)
assert.deepEqual(sessions.get("override").model, manual)
console.log("Configured agents select the first available role model without overriding a manually selected model")

const accounts = ["first", "second", "third"].map((id) => ({
  id, label: `${id}@example.invalid`, type: "credential", method: "oauth",
}))
async function setupAccounts(connections = accounts, tokenLifetime = () => 60_000) {
  const hooks = new Map()
  await plugin.setup({
    options: {
      fallback: false,
      roles: { default: ["openai/model"] },
      codexAccountOrder: ["first", "second", "third"],
    },
    command: { transform: () => {} },
    storage: memoryStorage(),
    rpc: { register: async () => rpcRegistration },
    session: { hook: (name, callback) => { hooks.set(name, callback) } },
    integration: {
      get: async () => ({ data: { connections: connections.toReversed() } }),
      connection: { resolve: async ({ id }) => ({
        type: "oauth", methodID: "chatgpt-browser", access: `fixture-${id}`,
        expires: Date.now() + tokenLifetime(id), metadata: { accountId: id },
      }) },
    },
    event: { async *subscribe() {} },
  })
  return hooks
}
const hooks = await setupAccounts()

const codex = { providerID: "openai", id: "model" }
const base = { sessionID: "one", model: codex, kind: "primary" }
const handshake = (sessionID = "one", url = "wss://chatgpt.com/backend-api/codex/responses") => ({
  ...base, sessionID, url, headers: { Authorization: "Bearer fixture-native" },
})
const applyHandshake = async (event) => {
  await hooks.get("experimental.ws.handshake")?.(event)
  return new Headers(event.headers).get("authorization")
}
const failed = () => ({
  ...base, attempt: 1, error: { type: "provider.chatgpt-limit", status: 429 },
  decision: { retry: false },
})

assert.deepEqual(await Promise.all([applyHandshake(handshake()), applyHandshake(handshake("two"))]), [
  "Bearer fixture-first", "Bearer fixture-first",
])
assert.equal(await applyHandshake(handshake("one", "wss://chatgpt.com.example.invalid/backend-api/codex/responses")), "Bearer fixture-native")
assert.equal(await applyHandshake(handshake()), "Bearer fixture-first")

const withoutQuotaResponse = failed()
await hooks.get("retry")(withoutQuotaResponse)
assert.deepEqual(withoutQuotaResponse.decision, { retry: false })
for (const next of ["second", "third"]) {
  await hooks.get("experimental.ws.receive")({
    ...base, frame: JSON.stringify({ type: "error", status: 429, error: { type: "usage_limit_reached" } }),
  })
  const retry = failed()
  await hooks.get("retry")(retry)
  assert.deepEqual(retry.decision, { retry: true, delay: 0 })
  assert.equal(await applyHandshake(handshake()), `Bearer fixture-${next}`)
}
await hooks.get("experimental.ws.receive")({
  ...base, frame: JSON.stringify({ type: "error", status: 429, error: { type: "usage_limit_reached" } }),
})
const exhausted = failed()
await hooks.get("retry")(exhausted)
assert.deepEqual(exhausted.decision, { retry: false })

const realNow = Date.now
try {
  const now = realNow() + 31 * 60_000
  Date.now = () => now
  const request = new Request("https://chatgpt.com/backend-api/codex/responses", {
    headers: { Authorization: "Bearer fixture-native" },
  })
  await hooks.get("http.request")({ ...base, request })
  assert.equal(request.headers.get("authorization"), "Bearer fixture-first")
  assert.equal(request.headers.get("chatgpt-account-id"), "first")
  await hooks.get("http.response")({ ...base, request, response: new Response(null, { status: 429 }) })
  const afterHTTP = failed()
  await hooks.get("retry")(afterHTTP)
  assert.deepEqual(afterHTTP.decision, { retry: true, delay: 0 })
  assert.equal(await applyHandshake(handshake("two")), "Bearer fixture-second")
  assert.equal(await applyHandshake({ ...handshake(), kind: "title" }), "Bearer fixture-native")
} finally {
  Date.now = realNow
}
console.log("Codex rotated HTTP and WebSocket accounts on observed quota errors, shared cooldowns, and confined credentials to Codex")

// Move this regression test with Codex account fallback in task 6273c0c1c2ee.
async function checkAccountModelFallback(transport, hasReserve) {
  const tokenLifetimes = new Map()
  const connections = hasReserve ? accounts : accounts.slice(0, 2)
  const routing = await setupAccounts(connections, (id) => tokenLifetimes.get(id) ?? 60_000)
  const selected = { providerID: "openai", id: "gpt-6.2-sol", variant: "high" }
  const event = { sessionID: "model-retry", model: selected, kind: "primary" }
  const unsupported = {
    code: "model_not_found",
    message: "The 'gpt-6.2-sol' model is not supported when using Codex with a ChatGPT account.",
  }
  const quota = { type: "provider.chatgpt-limit", status: 429, retryAfterMs: 1 }
  const rejected = { type: "provider.error", status: 400, message: unsupported.message }
  const retryNow = { retry: true, delay: 0 }
  const stop = { retry: false }

  async function send(requestEvent, account) {
    const expectedModel = { ...requestEvent.model }
    const parameters = { model: expectedModel.id, reasoning: { effort: expectedModel.variant }, input: "fixture", store: false }
    const headers = { Authorization: "Bearer fixture-native", "X-Fixture": "keep" }
    let input
    let sentHeaders
    if (transport === "http") {
      const body = JSON.stringify(parameters)
      const request = new Request("https://chatgpt.com/backend-api/codex/responses", { method: "POST", headers, body })
      input = { ...requestEvent, request }
      await routing.get("http.request")(input)
      assert.equal(input.request.method, "POST")
      assert.equal(await input.request.clone().text(), body)
      sentHeaders = input.request.headers
    } else {
      const url = "wss://chatgpt.com/backend-api/codex/responses"
      const frame = JSON.stringify({ type: "response.create", ...parameters })
      input = { ...requestEvent, url, headers, frame }
      await routing.get("experimental.ws.handshake")(input)
      assert.equal(input.url, url)
      assert.equal(input.frame, frame)
      sentHeaders = new Headers(input.headers)
    }
    assert.deepEqual(input.model, expectedModel)
    assert.equal(sentHeaders.get("authorization"), `Bearer fixture-${account}`)
    assert.equal(sentHeaders.get("chatgpt-account-id"), account)
    assert.equal(sentHeaders.get("x-fixture"), "keep")
    return input
  }

  async function receive(input, status, error) {
    if (transport === "http") {
      const body = error ? { error } : { output: [] }
      const response = Response.json(body, { status })
      await routing.get("http.response")({ ...input, response })
      assert.deepEqual(await response.json(), body)
    } else {
      const message = error ? { type: "response.failed", status, response: { error } } : { type: "response.completed" }
      await routing.get("experimental.ws.receive")({ ...input, frame: JSON.stringify(message) })
    }
  }

  async function retry(requestEvent, error, decision = stop) {
    const input = { ...requestEvent, error, decision }
    await routing.get("retry")(input)
    return input.decision
  }

  let now = realNow()
  try {
    Date.now = () => now
    if (transport === "http") {
      const ordinary = { code: "invalid_request_error", message: "Invalid input." }
      for (const reverse of [false, true]) {
        const concurrent = { ...event, sessionID: `parallel-http-${reverse}` }
        const first = await send(concurrent, "first")
        const second = await send(concurrent, "first")
        const replies = [[first, unsupported], [second, ordinary]]
        if (reverse) replies.reverse()
        for (const [request, error] of replies) await receive(request, 400, error)
        assert.deepEqual(await retry(second, rejected), stop)
        assert.deepEqual(await retry(first, rejected), stop)
      }
      const concurrent = { ...event, sessionID: "parallel-http-mixed-errors" }
      const ordinaryRequest = await send(concurrent, "first")
      const unsupportedRequest = await send(concurrent, "first")
      await receive(ordinaryRequest, 400, ordinary)
      await receive(unsupportedRequest, 400, unsupported)
      assert.deepEqual(await retry(ordinaryRequest, { ...rejected, message: ordinary.message }), stop)

      const identical = { ...event, sessionID: "parallel-http-identical-errors" }
      const one = await send(identical, "first")
      const two = await send(identical, "first")
      await receive(two, 400, unsupported)
      await receive(one, 400, unsupported)
      assert.deepEqual(await retry(one, rejected), stop)
      assert.deepEqual(await retry(two, rejected), stop)
    }

    const limited = { code: "usage_limit_reached" }
    await receive(await send(event, "first"), 429, limited)
    assert.deepEqual(await retry(event, quota), retryNow)
    await receive(await send(event, "second"), 400, unsupported)
    // The first account's cooldown expires during the chain. It must still be skipped.
    now += 2
    if (hasReserve) {
      assert.deepEqual(await retry(event, rejected), retryNow)
      await receive(await send(event, "third"), 200)
      assert.deepEqual(await retry(event, rejected), stop)
    } else {
      assert.deepEqual(await retry(event, rejected, { retry: true, delay: 50 }), stop)
    }
    assert.deepEqual(event.model, { providerID: "openai", id: "gpt-6.2-sol", variant: "high" })

    const other = { ...event, sessionID: "other-model", model: { ...selected, id: "another-model" } }
    await receive(await send(other, "first"), 429, limited)
    assert.deepEqual(await retry(other, quota), retryNow)
    await receive(await send(other, "second"), 200)

    const fresh = { ...event, sessionID: "unrelated-error" }
    const nativeDecision = { retry: true, delay: 50 }
    await receive(await send(fresh, "second"), 400, { ...unsupported, code: "invalid_request_error" })
    assert.deepEqual(await retry(fresh, rejected), stop)
    await receive(await send(fresh, "second"), 400, { ...unsupported, message: "The model does not exist." })
    assert.deepEqual(await retry(fresh, rejected, nativeDecision), nativeDecision)

    const fromCooldown = { ...event, sessionID: "first-already-on-cooldown" }
    await receive(await send(fromCooldown, "second"), 400, unsupported)
    // The first account was skipped before the first attempt and is now off cooldown.
    now += 2
    assert.deepEqual(await retry(fromCooldown, rejected), hasReserve ? retryNow : stop)
    if (hasReserve) await receive(await send(fromCooldown, "third"), 200)

    const pending = { ...event, sessionID: "pending-retry" }
    await receive(await send(pending, "first"), 429, limited)
    assert.deepEqual(await retry(pending, quota), retryNow)
    const parallel = { ...event, sessionID: "parallel-quota" }
    await receive(await send(parallel, "second"), 429, limited)
    assert.deepEqual(await retry(parallel, quota), hasReserve ? retryNow : stop)
    // The second account entered cooldown between retry approval and dispatch.
    const noEligibleAccount = { message: "No eligible configured Codex accounts remain for gpt-6.2-sol" }
    if (hasReserve) {
      await receive(await send(pending, "third"), 200)
    } else {
      await assert.rejects(send(pending, "third"), noEligibleAccount)
    }

    now += 2
    tokenLifetimes.set("second", 1)
    const expiring = { ...event, sessionID: "expiring-retry-token" }
    await receive(await send(expiring, "first"), 429, limited)
    assert.deepEqual(await retry(expiring, quota), retryNow)
    // The saved token expires after selection, as does the first account's cooldown.
    now += 1
    if (hasReserve) {
      await receive(await send(expiring, "third"), 200)
    } else {
      await assert.rejects(send(expiring, "third"), noEligibleAccount)
    }
  } finally {
    Date.now = realNow
  }
}

for (const transport of ["http", "ws"]) {
  await checkAccountModelFallback(transport, true)
  await checkAccountModelFallback(transport, false)
}
console.log("Codex preserved the request while rotating past account-specific model errors and stopped at the end of the queue")

const roleStorage = memoryStorage()
const roleSession = { role: "review", model: "cursor/gpt#high" }
const roleSessions = new Map([["roles", { model: { providerID: "cursor", id: "gpt", variant: "high" }, time: {} }]])
let roleRpc
let runRoleSettings
let switches = 0
const catalog = [
  { providerID: "cursor", id: "gpt", name: "GPT", enabled: true, status: "active", variants: [{ id: "high" }, { id: "max" }] },
  { providerID: "openai", id: "gpt", name: "GPT", enabled: true, status: "active", variants: [{ id: "high" }] },
  { providerID: "cursor", id: "composer", name: "Composer", enabled: true, status: "active", variants: [{ id: "off" }] },
  { providerID: "openrouter", id: "org/model:free", name: "Free", enabled: true, status: "active", variants: [] },
]
const setupRoles = async () => {
  roleStorage.values.set("roles", roleSession)
  await plugin.setup({
    options: {
      fallback: false,
      roles: {
        review: ["cursor/gpt:high", "openai/gpt:high"],
        fixer: ["openai/gpt:high", "cursor/composer:off"],
      },
    },
    command: { transform: (register) => register({ add: (command) => { runRoleSettings = command.execute } }) },
    model: { list: async () => ({ data: catalog }) },
    event: { async *subscribe() {} },
    session: {
      hook: () => {},
      get: async ({ sessionID }) => roleSessions.get(sessionID),
      switchModel: async ({ sessionID, model }) => { roleSessions.get(sessionID).model = model; switches += 1 },
    },
    storage: roleStorage,
    rpc: { register: async (_, handlers) => { roleRpc = handlers; return rpcRegistration } },
  })
}

await setupRoles()
const initial = await roleRpc.overview({ sessionID: "roles" }, rpcContext)
assert.deepEqual(initial.roles.map(({ name }) => name), ["review", "fixer"])
assert.equal(initial.defaults, true)
assert.equal(initial.fallbackEnabled, false)
assert.equal(initial.fallbackRevert, "cooldown-expiry")
assert.deepEqual(initial.roles.find(({ name }) => name === "review").fallback, ["cursor/gpt:high", "openai/gpt:high"])
assert.deepEqual(initial.catalog.map(({ providerID, id }) => `${providerID}/${id}`), ["cursor/composer", "cursor/gpt", "openai/gpt", "openrouter/org/model:free"])

const reordered = await roleRpc.reorder({ order: ["fixer", "review"], sessionID: "roles" }, rpcContext)
assert.deepEqual(reordered.roles.map(({ name }) => name), ["fixer", "review"])
assert.match(reordered.notice, /fallback was not changed/i)
assert.match(reordered.notice, /current session model .* was not changed/i)
assert.deepEqual(reordered.roles.find(({ name }) => name === "review").models, ["cursor/gpt:high", "openai/gpt:high"])

const changed = await roleRpc.setModels({
  role: "review", models: ["openai/gpt:high"], sessionID: "roles",
}, rpcContext)
assert.deepEqual(changed.roles.find(({ name }) => name === "review").models, ["openai/gpt:high"])
assert.deepEqual(changed.roles.find(({ name }) => name === "review").fallback, ["cursor/gpt:high", "openai/gpt:high"])
assert.deepEqual(changed.roles.find(({ name }) => name === "fixer").models, ["openai/gpt:high", "cursor/composer:off"])
assert.match(changed.notice, /remains in the configured fallback/i)
assert.equal(changed.conflict, true)
assert.equal(switches, 0)

await runRoleSettings({ sessionID: "roles", prompt: { text: "review" } })
assert.deepEqual(roleSessions.get("roles").model, { providerID: "openai", id: "gpt", variant: "high" })
assert.equal(switches, 1)

const included = await roleRpc.setModels({
  role: "review", models: ["openai/gpt:high"], sessionID: "roles",
}, rpcContext)
assert.doesNotMatch(included.notice, /remains in the configured fallback/i)
assert.equal(included.conflict, undefined)
assert.equal(switches, 1)

const beforeInvalid = JSON.stringify(roleStorage.values.get("role-settings"))
const stale = await roleRpc.setModels({
  role: "review", models: ["cursor/composer:off"], expectedModels: ["cursor/gpt:high"], sessionID: "roles",
}, rpcContext)
assert.equal(stale.type, "stale_models")
assert.equal(JSON.stringify(roleStorage.values.get("role-settings")), beforeInvalid)
const invalid = await roleRpc.setModels({ role: "review", models: [] }, rpcContext)
assert.equal(invalid.type, "invalid_models")
assert.equal(JSON.stringify(roleStorage.values.get("role-settings")), beforeInvalid)
const unknown = await roleRpc.setModels({ role: "review", models: ["unknown/model"] }, rpcContext)
assert.equal(unknown.type, "unknown_model")
assert.equal(JSON.stringify(roleStorage.values.get("role-settings")), beforeInvalid)

const explicitList = await roleRpc.setModels({
  role: "review", models: ["openai/gpt:high", "cursor/composer:off"], sessionID: "roles",
}, rpcContext)
assert.deepEqual(explicitList.roles.find(({ name }) => name === "review").models, ["openai/gpt:high", "cursor/composer:off"])

const explicitModel = await roleRpc.select({
  sessionID: "roles", role: "review", model: "cursor/composer:off",
}, rpcContext)
assert.deepEqual(roleSessions.get("roles").model, { providerID: "cursor", id: "composer", variant: "off" })
assert.match(explicitModel.notice, /selected @review: cursor\/composer#off/i)
assert.equal(switches, 2)

const explicitFirst = await roleRpc.select({ sessionID: "roles", role: "review" }, rpcContext)
assert.deepEqual(roleSessions.get("roles").model, { providerID: "openai", id: "gpt", variant: "high" })
assert.match(explicitFirst.notice, /selected @review: openai\/gpt#high/i)
assert.equal(switches, 3)

const invalidSelect = await roleRpc.select({
  sessionID: "roles", role: "review", model: "cursor/gpt:high",
}, rpcContext)
assert.equal(invalidSelect.type, "invalid_model")

await assert.rejects(
  runRoleSettings({ sessionID: "roles", prompt: { text: "missing" } }),
  /Usage: \/role <fixer \| review \| off>/,
)

const restarted = await plugin.setup({
  options: {
    fallback: false,
    roles: {
      review: ["cursor/gpt:high", "openai/gpt:high"],
      fixer: ["openai/gpt:high", "cursor/composer:off"],
    },
  },
  command: { transform: () => {} },
  model: { list: async () => ({ data: catalog }) },
  event: { async *subscribe() {} },
  session: {
    hook: () => {},
    get: async ({ sessionID }) => roleSessions.get(sessionID),
    switchModel: async ({ sessionID, model }) => { roleSessions.get(sessionID).model = model; switches += 1 },
  },
  storage: roleStorage,
  rpc: { register: async (_, handlers) => { roleRpc = handlers; return rpcRegistration } },
})
assert.equal(typeof restarted, "function")
const afterRestart = await roleRpc.overview({ sessionID: "roles" }, rpcContext)
assert.deepEqual(afterRestart.roles.map(({ name }) => name), ["fixer", "review"])
assert.deepEqual(afterRestart.roles.find(({ name }) => name === "review").models, ["openai/gpt:high", "cursor/composer:off"])
assert.deepEqual(afterRestart.roles.find(({ name }) => name === "review").fallback, ["cursor/gpt:high", "openai/gpt:high"])
assert.equal(afterRestart.fallbackEnabled, false)

const savedFallback = await roleRpc.setFallback({ sessionID: "roles", enabled: true, revert: "never" }, rpcContext)
assert.equal(savedFallback.fallbackEnabled, true)
assert.equal(savedFallback.fallbackRevert, "never")
assert.equal(savedFallback.defaults, false)
assert.match(savedFallback.notice, /current session model was not changed/i)
assert.equal(switches, 3)
const rejectedFallback = await roleRpc.setFallback({ enabled: true, revert: "later" }, rpcContext)
assert.equal(rejectedFallback.type, "invalid_fallback")
const keptFallback = await roleRpc.overview({ sessionID: "roles" }, rpcContext)
assert.equal(keptFallback.fallbackEnabled, true)
assert.equal(keptFallback.fallbackRevert, "never")

await roleRpc.select({ sessionID: "roles", role: "review", model: "cursor/composer:off" }, rpcContext)
const reset = await roleRpc.reset({ sessionID: "roles" }, rpcContext)
assert.equal(reset.defaults, true)
assert.equal(reset.fallbackEnabled, false)
assert.equal(reset.fallbackRevert, "cooldown-expiry")
assert.deepEqual(reset.roles.map(({ name }) => name), ["review", "fixer"])
assert.equal(roleStorage.values.has("role-settings"), false)
assert.equal(reset.conflict, true)
assert.match(reset.notice, /no longer in.*@review/i)
assert.equal(roleSessions.get("roles").model.id, "composer")
console.log("Role availability stayed separate from configured fallback and persisted through restart")

const variants = await roleRpc.setModels({
  role: "review", models: ["cursor/gpt:high", "cursor/gpt:max"], sessionID: "roles",
}, rpcContext)
assert.deepEqual(variants.roles?.[0].models, ["cursor/gpt:high", "cursor/gpt:max"], variants.message)
const selection = await roleRpc.select({ sessionID: "roles", role: "review", model: "cursor/gpt:max" }, rpcContext)
assert.match(selection.notice ?? "", /cursor\/gpt#max/, selection.message)
assert.equal(roleSessions.get("roles").model.variant, "max")

roleStorage.values.delete("roles")
const unrelated = await roleRpc.setModels({
  role: "fixer", models: ["openai/gpt:high", "cursor/composer:off"], sessionID: "roles",
}, rpcContext)
assert.equal(unrelated.conflict, undefined)
assert.doesNotMatch(unrelated.notice, /no longer in the explicit selection/i)
assert.equal(roleSessions.get("roles").model.variant, "max")

await roleRpc.select({ sessionID: "roles", role: "review", model: "cursor/gpt:high" }, rpcContext)
const removedVariant = await roleRpc.setModels({
  role: "review", models: ["cursor/gpt:max", "openrouter/org/model:free"], sessionID: "roles",
}, rpcContext)
assert.equal(removedVariant.conflict, true)
assert.match(removedVariant.notice, /cursor\/gpt:high.*remains in the configured fallback/i)
assert.equal(roleSessions.get("roles").model.variant, "high")
await roleRpc.select({ sessionID: "roles", role: "review", model: "openrouter/org/model:free#" }, rpcContext)
assert.deepEqual(roleSessions.get("roles").model, { providerID: "openrouter", id: "org/model:free" })

const fallbackStorage = memoryStorage()
const fallbackSessions = new Map([["fallback", {
  model: { providerID: "cursor", id: "primary", variant: "high" }, outcome: "failed", time: {},
}]])
fallbackStorage.values.set("fallback", { role: "review", model: "cursor/primary#high" })
const fallbackCatalog = [
  { providerID: "cursor", id: "primary", name: "Primary", enabled: true, status: "active", variants: [{ id: "high" }] },
  { providerID: "cursor", id: "backup", name: "Backup", enabled: true, status: "active", variants: [{ id: "off" }] },
  { providerID: "cursor", id: "extra", name: "Extra", enabled: true, status: "active", variants: [] },
]
let fallbackRpc
const selectionUpdates = []
let promptFallback
let failedSeenResolve
let startEventsResolve
const failedSeen = new Promise((resolve) => { failedSeenResolve = resolve })
const startEvents = new Promise((resolve) => { startEventsResolve = resolve })
async function* fallbackEvents() {
  await startEvents
  yield {
    type: "session.step.started", created: 1, location: { directory: "/tmp/opencode-roles-fallback" },
    data: { sessionID: "fallback", model: { providerID: "cursor", id: "primary", variant: "high" } },
  }
  yield {
    type: "session.execution.failed", created: 2, location: { directory: "/tmp/opencode-roles-fallback" },
    data: { sessionID: "fallback", error: { type: "provider.rate-limit" } },
  }
  failedSeenResolve()
  await new Promise(() => {})
}
await plugin.setup({
  options: {
    fallback: true,
    roles: { review: ["cursor/primary:high", "cursor/backup:off"] },
  },
  command: { transform: () => {} },
  model: { list: async () => ({ data: fallbackCatalog }) },
  event: { subscribe: () => fallbackEvents() },
  session: {
    hook: (name, callback) => { if (name === "prompt") promptFallback = callback },
    get: async ({ sessionID }) => fallbackSessions.get(sessionID),
    switchModel: async ({ sessionID, model }) => { fallbackSessions.get(sessionID).model = model },
  },
  storage: fallbackStorage,
  rpc: { register: async (_, handlers) => {
    fallbackRpc = handlers
    return { events: { emit: async (event, { sessionID }) => {
      selectionUpdates.push({ event, sessionID, bound: fallbackStorage.values.get(sessionID)?.model })
    } } }
  } },
  location: { directory: "/tmp/opencode-roles-fallback" },
})
const narrowed = await fallbackRpc.setModels({
  role: "review", models: ["cursor/primary:high"], sessionID: "fallback",
}, rpcContext)
assert.match(narrowed.notice, /remains in the configured fallback/i)
assert.equal(narrowed.conflict, true)
assert.deepEqual(narrowed.roles.find(({ name }) => name === "review").fallback, ["cursor/primary:high", "cursor/backup:off"])
assert.deepEqual(fallbackSessions.get("fallback").model, { providerID: "cursor", id: "primary", variant: "high" })
startEventsResolve()
await failedSeen
await promptFallback({ sessionID: "fallback" })
assert.deepEqual(fallbackSessions.get("fallback").model, { providerID: "cursor", id: "backup", variant: "off" })
assert.deepEqual(selectionUpdates, [{
  event: "selectionChanged", sessionID: "fallback", bound: "cursor/backup#off",
}])
console.log("Fallback still followed the configured chain after the explicit availability list was narrowed")

await fallbackRpc.setModels({ role: "review", models: ["cursor/primary:high", "cursor/extra"] }, rpcContext)
const outsideFallback = await fallbackRpc.select({
  sessionID: "fallback", role: "review", model: "cursor/extra",
}, rpcContext)
assert.equal(outsideFallback.conflict, true)
assert.match(outsideFallback.notice, /fallback cannot continue from this model/i)
assert.equal(fallbackSessions.get("fallback").model.id, "extra")
assert.deepEqual(outsideFallback.roles[0].fallback, ["cursor/primary:high", "cursor/backup:off"])

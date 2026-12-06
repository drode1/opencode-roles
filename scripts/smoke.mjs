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
  session: {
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

const hooks = new Map()
const accounts = ["first", "second", "third"].map((id) => ({
  id, label: `${id}@example.invalid`, type: "credential", method: "oauth",
}))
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
    get: async () => ({ data: { connections: accounts.toReversed() } }),
    connection: { resolve: async ({ id }) => ({
      type: "oauth", methodID: "chatgpt-browser", access: `fixture-${id}`,
      expires: Date.now() + 60_000, metadata: { accountId: id },
    }) },
  },
  event: { async *subscribe() {} },
})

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
    session: {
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
  session: {
    get: async ({ sessionID }) => roleSessions.get(sessionID),
    switchModel: async ({ sessionID, model }) => { roleSessions.get(sessionID).model = model; switches += 1 },
  },
  storage: roleStorage,
  rpc: { register: async (_, handlers) => { roleRpc = handlers; return rpcRegistration } },
})
assert.equal(restarted, undefined)
const afterRestart = await roleRpc.overview({ sessionID: "roles" }, rpcContext)
assert.deepEqual(afterRestart.roles.map(({ name }) => name), ["fixer", "review"])
assert.deepEqual(afterRestart.roles.find(({ name }) => name === "review").models, ["openai/gpt:high", "cursor/composer:off"])
assert.deepEqual(afterRestart.roles.find(({ name }) => name === "review").fallback, ["cursor/gpt:high", "openai/gpt:high"])

await roleRpc.select({ sessionID: "roles", role: "review", model: "cursor/composer:off" }, rpcContext)
const reset = await roleRpc.reset({ sessionID: "roles" }, rpcContext)
assert.equal(reset.defaults, true)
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

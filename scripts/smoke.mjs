import assert from "node:assert/strict"
import plugin from "../dist/server.js"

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
  storage: { set: async () => {} },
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
  storage: { get: async (key) => states.get(key), set: async (key, value) => states.set(key, value) },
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

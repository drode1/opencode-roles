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

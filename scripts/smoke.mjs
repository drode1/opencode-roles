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

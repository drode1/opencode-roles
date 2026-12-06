const { test } = require("node:test")
const assert = require("node:assert/strict")
const { readFileSync } = require("node:fs")
const { createRequire } = require("node:module")
const { runInNewContext } = require("node:vm")

const entry = require.resolve("../plugins/roles/init.js")
const localRequire = createRequire(entry)
const config = {
  roles: [
    { name: "fix", fallback: ["a/m:low", "a/m:low", "a/m:High"] },
    { name: "review", fallback: ["b/m", "a/m:High"], models: [] },
  ],
  agentRoles: { reviewer: "review" },
}

// A fresh window gets new commands, but shares the persistent host stores.
function launch(saved, dialog, sessionId = "s") {
  const commands = new Map()
  const module = { exports: {} }
  runInNewContext(readFileSync(entry, "utf8"), {
    module, require: id => id === "@opencode/plugin" ? { defineWindow: setup => setup } : localRequire(id),
  })
  module.exports({
    AddCommand(command) { commands.set(command.slash.name, command.run) },
    GetService(name) {
      if (name === "Dialog") return dialog
      if (name === "Sessions") return { Routed: () => ({ id: sessionId, serverId: "local" }) }
      assert.equal(name, "Store", "Запуск и команды не должны обращаться к сервису модели")
      return {
        Value: (key, fallback) => ({
          Get: () => saved.get(key) ?? fallback, Set: value => saved.set(key, value),
        }),
        SessionValue: (key, fallback) => ({
          Get: id => saved.get(`${key}:${id}`) ?? fallback,
          Set: (id, value) => saved.set(`${key}:${id}`, value),
        }),
      }
    },
  })
  return commands
}

test("settings and session selection survive restart without changing the chain", async () => {
  const saved = new Map()
  const commands = launch(saved, {
    PromptAsync: () => JSON.stringify(config),
    SelectAsync({ options }) {
      assert.deepEqual(Array.from(options, o => [o.value, o.description]), [
        ["", undefined], ["fix", "a/m:low, a/m:High"], ["review", ""],
      ])
      return "review"
    },
  })
  assert.equal(saved.size, 0)
  await commands.get("roles")()
  await commands.get("role")()
  for (const [id, expected] of [["s", "review"], ["other", ""]]) {
    const restarted = launch(saved, {
      PromptAsync({ initial }) { assert.deepEqual(JSON.parse(initial), config); return null },
      SelectAsync({ value }) { assert.equal(value, expected); return null },
    }, id)
    await restarted.get("roles")()
    await restarted.get("role")()
  }
  assert.deepEqual([...saved], [["config", JSON.stringify(config)], ["selection:s", "review"]])
})

test("cancel leaves empty stores untouched", async () => {
  const saved = new Map()
  const commands = launch(saved, { PromptAsync: () => null, SelectAsync: () => null })
  await commands.get("roles")()
  await commands.get("role")()
  assert.equal(saved.size, 0)
})

test("stale dialog cannot overwrite the first saved edit", async () => {
  const saved = new Map()
  const first = launch(saved, { PromptAsync: () => JSON.stringify(config) })
  let warned = false
  const second = launch(saved, {
    async PromptAsync() { await first.get("roles")(); return '{"roles":[],"agentRoles":{}}' },
    AlertAsync({ title }) { assert.match(title, /другом окне/); warned = true },
  })
  await second.get("roles")()
  assert.equal(warned, true)
  assert.deepEqual(JSON.parse(saved.get("config")), config)
})

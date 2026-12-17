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
  const ui = {
    col: (_, children) => children, row: (_, children) => children,
    field: props => props, button: props => props, text: text => text, divider: () => null, select: props => props,
    dragItem: (_props, children) => children, dropZone: (_props, children) => children,
  }
  let panel
  const module = { exports: {} }
  runInNewContext(readFileSync(entry, "utf8"), {
    module, require: id => id === "@opencode/plugin" ? { defineWindow: setup => setup } : id === "@opencode/ui" ? ui : localRequire(id),
  })
  module.exports({
    CreateEditor: text => ({ Text: () => text, SetText: value => { text = value } }),
    AddSettingsPage(spec) { dialog.spec = panel = spec; return { Refresh() {} } },
    AddCommand(command) { if (sessionId || !command.requiresSession) commands.set(command.slash.name, command.run) },
    GetService(name) {
      if(name==="I18n")return {T:key=>require("../plugins/roles/locales/ru.json")[key]};
      if (name === "Server") return { Resource: () => ({status:"ready",json:[{info:{plugins:[{package:"git+file:///mirror/opencode-roles-server.git#abc",options:{roles:{configured:["openai/test"]},agentRoles:{build:"configured"}}}]}}]}) }
      if (name === "Layout") return { OpenSettings(id) { assert.equal(id, panel.id); commands.set("opened", panel.title) } }
      if (name === "Dialog") return dialog
      if (name === "Sessions") return { Routed: () => sessionId && ({ id: sessionId, serverId: "local" }) }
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
  const saved = new Map([["config", JSON.stringify(config)]])
  const commands = launch(saved, {
    SelectAsync({ options }) {
      assert.deepEqual(Array.from(options, o => [o.value, o.description]), [
        ["", undefined], ["fix", "a/m:low, a/m:High"], ["review", ""],
      ])
      return "review"
    },
  })
  await commands.get("roles")()
  assert.equal(commands.get("opened"), "Roles")
  await commands.get("role")()
  for (const [id, expected] of [["s", "review"], ["other", ""]]) {
    const restarted = launch(saved, {
      SelectAsync({ value }) { assert.equal(value, expected); return null },
    }, id)
    await restarted.get("roles")()
    await restarted.get("role")()
  }
  assert.deepEqual([...saved], [["config", JSON.stringify(config)], ["selection:s", "review"]])
})

test("session role selection shows live source manual list without changing model", async () => {
  const linked = { roles: [config.roles[0], { name:"linked", sourceRole:"fix" }], agentRoles:{} }
  const saved = new Map([["config", JSON.stringify(linked)]])
  const commands = launch(saved, { SelectAsync({options}) {
    assert.equal(options[2].description, "a/m:low, a/m:High")
    return "linked"
  } })
  await commands.get("role")()
  assert.equal(saved.get("selection:s"), "linked")
})

test("cancel leaves empty stores untouched", async () => {
  const saved = new Map()
  const commands = launch(saved, { SelectAsync: ({options}) => { assert.ok(options.some(row => row.value === "configured")); return null } })
  await commands.get("roles")()
  await commands.get("role")()
  assert.equal(saved.size, 0)
})

test("before session selection /roles opens the editor and persists a reordered chain", () => {
  const saved = new Map([["config", JSON.stringify(config)]])
  const dialog = {}
  const commands = launch(saved, dialog, null)
  const nodes = () => dialog.spec.render({Handler: fn => fn}, {}).flat(Infinity)
  commands.get("roles")()
  assert.equal(commands.get("opened"), "Roles")
  nodes().filter(n => n?.text === "↑")[1].onPress()
  nodes().find(n => n?.text === "Сохранить").onPress()
  commands.delete("opened")
  commands.get("roles")()
  assert.equal(commands.get("opened"), "Roles")
  const expected = ["a/m:low", "a/m:High", "a/m:low"]
  assert.deepEqual(nodes().filter(n => n?.label === "Fallback").slice(0, 3).map(n => n.editor.Text()), expected)
  assert.deepEqual(JSON.parse(saved.get("config")).roles[0].fallback, expected)
  assert.equal(commands.has("role"), false)
})

test("/roles exposes the server editor on the same settings page", () => {
  const dialog = {}
  const commands = launch(new Map(), dialog)
  commands.get("roles")()
  const nodes = dialog.spec.render({Handler: fn => fn}, {}).flat(Infinity)
  const title = require("../plugins/roles/locales/ru.json")["editor.title"]
  assert.equal(nodes.filter(n => n?.text === "▸ " + title).length, 1)
  assert.equal(commands.get("opened"), "Roles")
})

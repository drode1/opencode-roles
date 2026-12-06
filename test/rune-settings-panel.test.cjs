const { test } = require("node:test")
const assert = require("node:assert/strict")
const { registerPanel } = require("../plugins/roles/settings-panel.js")

const initial = {
  roles: [{ name: "review", fallback: ["a/m:low", "b/m", "a/m:low"] }, { name: "fix", fallback: ["c/m"], models: [] }],
  agentRoles: { reviewer: "review" },
}

function fixture(locale="ru") {
  let saved = JSON.stringify(initial)
  const config = { Get: () => saved, Set: text => { saved = text } }
  const ui = {
    col: (_, children) => children, row: (_, children) => children,
    field: props => props, button: props => props, text: text => text, divider: () => null,
  }
  function window() {
    let panel, entry, opened
    registerPanel({
      GetService: name => name==="I18n"?{T:key=>require("../plugins/roles/locales/"+locale+".json")[key]}:({ OpenPanel: id => { opened = id } }),
      CreateEditor: (text) => ({ Text: () => text, SetText: value => { text = value } }),
      AddDialog: () => ({ Refresh() {} }),
      AddPanel: spec => { panel = spec; return { Refresh() {} } },
      AddSlot: spec => { entry = spec },
    }, ui, config)
    entry.render().onPress()
    assert.equal(opened, panel.id)
    const session = { sessionId: "fixture" }
    const nodes = () => panel.render({}, session).flat(Infinity)
    return {
      nodes, close: () => panel.onClose(session),
      press: (text, index = 0) => nodes().filter(node => node?.text === text)[index].onPress(),
      fields: label => nodes().filter(node => node?.label === label).map(node => node.editor),
    }
  }
  return { window, read: () => JSON.parse(saved) }
}

test("sidebar edit survives reopen with independent manual lists and original bindings", () => {
  const fixtureStore = fixture()
  const view = fixtureStore.window()
  view.press("↑") // second fallback moves before the first
  view.press("Задать ручной список")
  view.fields("Ручной список")[0].SetText("z/manual")
  view.fields("Имя роли")[0].SetText("inspect")
  view.press("Сохранить")
  view.close()
  const reopened = fixtureStore.window()
  assert.deepEqual(reopened.fields("Fallback").map(e => e.Text()), ["b/m", "a/m:low", "a/m:low", "c/m"])
  assert.deepEqual(fixtureStore.read(), {
    roles: [{ name: "inspect", fallback: ["b/m", "a/m:low", "a/m:low"], models: ["z/manual", "a/m:low"] }, initial.roles[1]],
    agentRoles: { reviewer: "inspect" },
  })
})

test("cancel and close discard edits; stale or invalid draft cannot overwrite the store", () => {
  const store = fixture()
  const first = store.window()
  const stale = store.window()
  stale.fields("Имя роли")[0].SetText("stale")
  first.fields("Имя роли")[0].SetText("fix")
  first.press("Сохранить")
  assert.deepEqual(store.read(), initial)
  first.press("Отменить")
  first.fields("Fallback")[0].SetText("z/m")
  first.press("Сохранить")
  stale.press("Сохранить")
  assert.ok(stale.nodes().some(n => typeof n === "string" && n.includes("Настройки изменились")))
  stale.press("Отменить")
  assert.equal(stale.fields("Fallback")[0].Text(), "z/m")
  stale.press("Наследовать fallback")
  stale.close()
  assert.deepEqual(store.read().roles[1].models, [])
})

test("empty manual list is explicitly identified and survives role reordering and agent reassignment", () => {
  const store = fixture()
  const view = store.window()
  assert.ok(view.nodes().includes("Ручной список пуст"))
  assert.ok(view.nodes().includes("Ручной список наследует fallback"))
  view.press("↓") // move review below fix
  view.press("Отвязать")
  view.press("Привязать агента")
  view.fields("Имя агента")[0].SetText("reviewer")
  view.press("Сохранить")
  view.close()
  const reopened = store.window()
  assert.deepEqual(reopened.fields("Имя роли").map(editor => editor.Text()), ["fix", "review"])
  assert.deepEqual(store.read(), { roles: [initial.roles[1], initial.roles[0]], agentRoles: { reviewer: "fix" } })
  assert.ok(reopened.nodes().includes("Ручной список пуст"))
})

test("reset removes only saved manual lists, including empty overrides", () => {
  const store = fixture()
  const view = store.window()
  const reset = "Сбросить все ручные списки"
  view.press("Задать ручной список")
  view.fields("Ручной список")[0].SetText("z/manual")
  view.press("Сохранить")
  const stale = store.window()
  assert.ok(stale.nodes().some(node => node?.text === reset))
  view.fields("Имя роли")[0].SetText("unsaved")
  view.press(reset)
  view.close()
  const reopened = store.window()
  assert.equal(reopened.nodes().filter(node => node === "Ручной список наследует fallback").length, 2)
  assert.ok(!reopened.nodes().some(node => node?.text === reset))
  assert.deepEqual(store.read(), {
    roles: [initial.roles[0], { name: "fix", fallback: ["c/m"] }], agentRoles: initial.agentRoles,
  })
  reopened.fields("Fallback")[0].SetText("new/model")
  reopened.press("Сохранить")
  stale.press(reset)
  assert.ok(stale.nodes().some(node => typeof node === "string" && node.includes("Настройки изменились")))
  assert.equal(store.read().roles[0].fallback[0], "new/model")
})

test("English panel keeps account and model identifiers",()=>{const view=fixture("en").window();assert.equal(view.fields("Role name")[0].Text(),"review");view.press("Save")})

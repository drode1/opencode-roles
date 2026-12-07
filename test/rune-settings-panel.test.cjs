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
    col: (props, children) => Object.assign(children, { props }), row: (_, children) => children,
    field: props => props, button: props => props, text: text => text, divider: () => null, select: props => props,
    dragItem: (props, children) => [props, children], dropZone: (props, children) => [props, children],
  }
  function window() {
    let panel, entry, opened
    registerPanel({
      GetService: name => name==="I18n"?{T:(key,args)=>require("../plugins/roles/locales/"+locale+".json")[key]?.replace("{{value}}",args?.value)}:name==="Models"?{List:()=>[{providerId:"provider",modelId:"model",name:"Model"}]}:name==="Dialog"?{SelectAsync:({options})=>Promise.resolve(options[0]?.value)}:({ OpenPanel: id => { opened = id } }),
      CreateEditor: (text) => ({ Text: () => text, SetText: value => { text = value } }),
      AddDialog: () => ({ Refresh() {} }),
      AddPanel: spec => { panel = spec; return { Refresh() {} } },
      AddSlot: spec => { entry = spec },
    }, ui, config)
    entry.render().onPress()
    assert.equal(opened, panel.id)
    const session = { sessionId: "fixture" }
    const render = () => panel.render({Handler: fn => fn}, session)
    const nodes = () => render().flat(Infinity)
    return {
      nodes, render, close: () => panel.onClose(session),
      press: (text, index = 0) => nodes().filter(node => node?.text === text)[index].onPress(),
      fields: label => nodes().filter(node => node?.label === label).map(node => node.editor),
    }
  }
  return { window, read: () => JSON.parse(saved) }
}

test("sidebar scroll viewport is constrained and contains the last role and Save", () => {
  const view = fixture().window()
  const root = view.render()
  assert.equal(root.props.h, "full")
  assert.equal(root.props.scrollY, true)
  assert.ok(root.flat(Infinity).includes("fix"))
  assert.ok(root.flat(Infinity).some(node => node?.text === "Сохранить"))
})

test("inside, before and after drops reorder only the target list", () => {
  const cases = [
    [0, 1, "inside", ["b/m", "a/m:low", "a/m:low"]],
    [1, 0, "inside", ["b/m", "a/m:low", "a/m:low"]],
    [0, 1, "before", initial.roles[0].fallback],
    [0, 1, "after", ["b/m", "a/m:low", "a/m:low"]],
    [1, 0, "before", ["b/m", "a/m:low", "a/m:low"]],
    [1, 0, "after", initial.roles[0].fallback],
    [0, 0, "inside", initial.roles[0].fallback],
  ]
  for (const [from, to, placement, expected] of cases) {
    const store = fixture()
    const view = store.window()
    const drops = view.nodes().filter(node => node?.onDrop)
    assert.equal(drops[0].group, drops[1].group)
    assert.notEqual(drops[0].group, drops[3].group)
    drops[to].onDrop({data:String(from), placement})
    view.press("Сохранить")
    assert.deepEqual(store.read().roles[0].fallback, expected, `${from} -> ${to} ${placement}`)
    assert.deepEqual(store.read().roles[1], initial.roles[1])
  }
})

test("dragging a fallback row only reorders that role and persists", () => {
  const store = fixture()
  const view = store.window()
  const drops = view.nodes().filter(node => node?.onDrop)
  assert.ok(drops.length >= 3)
  drops[0].onDrop({data:"1", placement:"before"})
  view.press("Сохранить")
  assert.deepEqual(store.read().roles[0].fallback, ["b/m", "a/m:low", "a/m:low"])
  assert.deepEqual(store.read().roles[1], initial.roles[1])
})

test("linked role follows a renamed source and prevents its deletion", () => {
  const store = fixture()
  const view = store.window()
  view.press("Привязать к роли: review")
  view.fields("Имя роли")[2].SetText("linked")
  view.fields("Имя роли")[0].SetText("renamed")
  view.nodes().filter(node => node?.label === "Удалить роль")[0].onPress()
  view.press("Сохранить")
  assert.equal(store.read().roles[2].sourceRole, "renamed")
  assert.equal(store.read().roles[0].name, "renamed")
  view.close()
  assert.ok(store.window().nodes().some(node => typeof node === "string" && node.includes("renamed")))
  assert.equal(store.window().nodes().filter(node => node === "m:low").length >= 2, true)
})

test("catalog selection adds a provider/model to an independent role", async () => {
  const store = fixture()
  const view = store.window()
  view.press("Добавить роль")
  view.fields("Имя роли")[2].SetText("own")
  await view.press("Выбрать из каталога", 3)
  view.press("Сохранить")
  assert.deepEqual(store.read().roles[2].fallback, ["provider/model"])
})

test("linked tables track source changes without changing independent roles or role order", async () => {
  const store = fixture()
  let view = store.window()
  view.press("Добавить роль")
  view.fields("Имя роли")[2].SetText("own")
  await view.press("Выбрать из каталога", 3)
  view.press("Привязать к роли: review")
  view.fields("Имя роли")[3].SetText("linked")
  view.press("Сохранить")
  view.close()
  view = store.window()
  const before = store.read().roles.map(role => role.name)
  const drops = view.nodes().filter(node => node?.onDrop)
  drops[0].onDrop({data:"1", placement:"before"})
  view.press("Сохранить")
  assert.deepEqual(store.read().roles.map(role => role.name), before)
  assert.deepEqual(store.read().roles.find(role => role.name === "own").fallback, ["provider/model"])
  view.close()
  view = store.window()
  const linked = view.render().find(node => Array.isArray(node) && node[0] === "linked")
  assert.ok(linked, "linked role is rendered")
  const linkedList = linked.flat(Infinity)
  const fallbackIndex = linkedList.indexOf("Связанная цепочка fallback")
  assert.ok(fallbackIndex >= 0)
  assert.deepEqual(linkedList.slice(fallbackIndex + 3, fallbackIndex + 9), ["b", "m", "a", "m:low", "a", "m:low"])
  view.press("↓")
  view.press("Сохранить")
  assert.deepEqual(store.read().roles.find(role => role.name === "review").fallback, ["b/m", "a/m:low", "a/m:low"])
})

test("linked role displays an explicitly empty manual list", () => {
  const store = fixture()
  const view = store.window()
  view.press("Привязать к роли: fix")
  view.fields("Имя роли")[2].SetText("linked")
  view.press("Сохранить")
  view.close()
  assert.equal(store.window().nodes().filter(node => node === "Ручной список пуст").length, 2)
})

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

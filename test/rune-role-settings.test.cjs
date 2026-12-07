const { test } = require("node:test")
const assert = require("node:assert/strict")

const config = {
  roles: [
    { name: "review", fallback: ["a/org/model:High", "b/backup:off"], models: ["b/backup:off"] },
    { name: "fix", fallback: ["b/fix"] },
  ],
  agentRoles: { reviewer: "review" },
}

test("linked roles resolve live chains and preserve empty manual lists", () => {
  const { parseConfig, resolveRole } = require("../plugins/roles/role-settings.js")
  const linked = { roles: [config.roles[0], { name: "middle", sourceRole: "review" }, { name: "last", sourceRole: "middle" }], agentRoles: { reviewer: "last" } }
  const parsed = parseConfig(JSON.stringify(linked))
  assert.deepEqual(resolveRole(parsed, "last").fallback, config.roles[0].fallback)
  assert.deepEqual(resolveRole(parsed, "last").models, config.roles[0].models)
  parsed.roles[0].models = []
  assert.deepEqual(resolveRole(parsed, "last").models, [])
  delete parsed.roles[0].models
  assert.equal(resolveRole(parsed, "last").models, undefined)
})

test("rejects missing and cyclic role sources", () => {
  const { parseConfig } = require("../plugins/roles/role-settings.js")
  for (const roles of [
    [{ name: "a", sourceRole: "missing" }],
    [{ name: "a", sourceRole: "b" }, { name: "b", sourceRole: "a" }],
  ]) assert.throws(() => parseConfig(JSON.stringify({ roles, agentRoles: {} })))
})

test("round trip preserves role order, variants, manual lists and bindings", () => {
  const parseConfig = text=>require("../plugins/roles/role-settings.js").parseConfig(text,k=>require("../plugins/roles/locales/ru.json")[k])
  const saved = parseConfig(JSON.stringify(config))
  saved.roles[0].models.pop()
  assert.deepEqual(parseConfig(JSON.stringify(saved)), {
    ...config, roles: [{ ...config.roles[0], models: [] }, config.roles[1]],
  })
})

test("rejects ambiguous roles, broken bindings and malformed model references", () => {
  const parseConfig = text=>require("../plugins/roles/role-settings.js").parseConfig(text,k=>require("../plugins/roles/locales/ru.json")[k])
  for (const invalid of [
    { ...config, roles: [config.roles[0], config.roles[0]] },
    { ...config, agentRoles: { reviewer: "missing" } },
    { ...config, roles: [{ name: "review", fallback: ["no-provider"] }] },
  ]) assert.throws(() => parseConfig(JSON.stringify(invalid)))
})

test("rejects duplicate manual references", () => {
  const parseConfig = text=>require("../plugins/roles/role-settings.js").parseConfig(text,k=>require("../plugins/roles/locales/ru.json")[k])
  const role = { ...config.roles[0], models: ["a/m:High", "a/m:High"] }
  assert.throws(() => parseConfig(JSON.stringify({ ...config, roles: [role] })), /повтор/)
})

for (const field of ["fallback", "models"]) {
  test(`${field} requires a model name and a nonempty explicit variant`, () => {
    const parseConfig = text=>require("../plugins/roles/role-settings.js").parseConfig(text,k=>require("../plugins/roles/locales/ru.json")[k])
    const parse = refs => parseConfig(JSON.stringify({
      ...config, roles: [{ ...config.roles[0], [field]: refs }],
    }))
    for (const ref of ["provider/:high", "provider/model:"]) {
      assert.throws(() => parse([ref]), /provider\/model/, ref)
    }
    const valid = ["provider/model", "provider/model:high", "provider/team/model:high"]
    assert.deepEqual(parse(valid).roles[0][field], valid)
  })
}

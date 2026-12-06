/** @typedef {{name: string, fallback: string[], models?: string[]}} Role */
/** @typedef {{roles: Role[], agentRoles: Record<string, string>}} RoleConfig */

/** @param {unknown} value */
function validList(value) {
  return Array.isArray(value) && value.every(model =>
    typeof model === "string" && /^[^\s/]+\/[^\s/:][^\s]*$/.test(model) && !model.endsWith(":"))
}

/** @param {string} text @returns {RoleConfig} */
function parseConfig(text) {
  const config = JSON.parse(text)
  if (!Array.isArray(config?.roles) || !config.agentRoles ||
      typeof config.agentRoles !== "object" || Array.isArray(config.agentRoles)) {
    throw new Error("Нужны массив roles и объект agentRoles.")
  }
  const names = new Set()
  for (const role of config.roles) {
    if (typeof role?.name !== "string" || !role.name.trim() ||
        role.name !== role.name.trim() || names.has(role.name)) {
      throw new Error("У каждой роли должно быть уникальное непустое имя.")
    }
    if (!validList(role.fallback) || !role.fallback.length ||
        (role.models !== undefined && !validList(role.models))) {
      throw new Error(`Проверьте цепочки роли ${role.name}: нужен формат provider/model[:variant] и непустой fallback.`)
    }
    if (role.models && new Set(role.models).size !== role.models.length) {
      throw new Error(`В ручном списке роли ${role.name} есть повтор модели.`)
    }
    names.add(role.name)
  }
  for (const [agent, role] of Object.entries(config.agentRoles)) {
    if (!agent.trim() || !names.has(role)) throw new Error(`Проверьте привязку агента ${agent}.`)
  }
  return config
}

module.exports = { parseConfig }

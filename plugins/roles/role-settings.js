/** @typedef {{name: string, fallback: string[], models?: string[]}} Role */
/** @typedef {{roles: Role[], agentRoles: Record<string, string>}} RoleConfig */

/** @param {unknown} value */
function validList(value) {
  return Array.isArray(value) && value.every(model =>
    typeof model === "string" && /^[^\s/]+\/[^\s/:][^\s]*$/.test(model) && !model.endsWith(":"))
}

/** @param {string} text @param {(key:string,args?:Record<string,string>)=>string} [tr] @returns {RoleConfig} */
function parseConfig(text,tr=(key)=>key) {
  const config = JSON.parse(text)
  if (!Array.isArray(config?.roles) || !config.agentRoles ||
      typeof config.agentRoles !== "object" || Array.isArray(config.agentRoles)) {
    throw new Error(tr("invalidRoles"))
  }
  const names = new Set()
  for (const role of config.roles) {
    if (typeof role?.name !== "string" || !role.name.trim() ||
        role.name !== role.name.trim() || names.has(role.name)) {
      throw new Error(tr("invalidName"))
    }
    if (!validList(role.fallback) || !role.fallback.length ||
        (role.models !== undefined && !validList(role.models))) {
      throw new Error(tr("chain",{value:role.name}))
    }
    if (role.models && new Set(role.models).size !== role.models.length) {
      throw new Error(tr("duplicateModel",{value:role.name}))
    }
    names.add(role.name)
  }
  for (const [agent, role] of Object.entries(config.agentRoles)) {
    if (!agent.trim() || !names.has(role)) throw new Error(tr("binding",{value:agent}))
  }
  return config
}

module.exports = { parseConfig }

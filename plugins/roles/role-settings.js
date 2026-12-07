/** @typedef {{name: string, fallback?: string[], models?: string[], sourceRole?: string}} Role */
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
    if (role.sourceRole !== undefined && (typeof role.sourceRole !== "string" || !role.sourceRole || role.fallback !== undefined || role.models !== undefined)) {
      throw new Error(tr("roleSource",{value:role.name}))
    }
    if (role.sourceRole === undefined && (!validList(role.fallback) || !role.fallback.length ||
        (role.models !== undefined && !validList(role.models)))) {
      throw new Error(tr("chain",{value:role.name}))
    }
    if (role.models && new Set(role.models).size !== role.models.length) {
      throw new Error(tr("duplicateModel",{value:role.name}))
    }
    names.add(role.name)
  }
  for (const role of config.roles) resolveRole(config, role.name, tr)
  for (const [agent, role] of Object.entries(config.agentRoles)) {
    if (!agent.trim() || !names.has(role)) throw new Error(tr("binding",{value:agent}))
  }
  return config
}

/** @param {RoleConfig} config @param {string} name @param {(key:string,args?:Record<string,string>)=>string} [tr] @returns {Role} */
function resolveRole(config, name, tr=(key)=>key) {
  const visited = new Set()
  let role = config.roles.find(item => item.name === name)
  while (role?.sourceRole !== undefined) {
    if (visited.has(role.name)) throw new Error(tr("roleSource", {value:name}))
    visited.add(role.name)
    const source = role.sourceRole
    role = config.roles.find(item => item.name === source)
  }
  if (!role) throw new Error(tr("roleSource", {value:name}))
  return role
}

module.exports = { parseConfig, resolveRole }

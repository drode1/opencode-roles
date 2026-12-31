import { readdir, readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join, parse } from "node:path"

export interface AgentRoleAlias {
  name: string
  role: string
}

function scalar(value: string): string | undefined {
  const trimmed = value.trim().replace(/^("[^"]*"|'[^']*')\s+#.*$/, "$1")
  if (!trimmed) return
  if (trimmed.startsWith("\"") && trimmed.endsWith("\"")) {
    try {
      const parsed = JSON.parse(trimmed)
      return typeof parsed === "string" ? parsed : undefined
    } catch {
      return
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) return trimmed.slice(1, -1).replace(/''/g, "'")
  return trimmed.replace(/\s+#.*$/, "").trim()
}

function roleName(value: string | undefined): string | undefined {
  if (!value) return
  const role = value.trim().replace(/^@/, "")
  return role && !/[\s/]/.test(role) ? role : undefined
}

/** Read only the scalar frontmatter fields needed to bind an agent to a role. An agent without a name is its file. */
export function parseAgentRoleFrontmatter(content: string, fileName?: string): AgentRoleAlias | undefined {
  const match = /^---\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)(?:\r?\n|$)/.exec(content)
  if (!match) return

  let name = fileName
  let explicitRole: string | undefined
  let model: string | undefined
  for (const line of match[1].split(/\r?\n/)) {
    const field = /^(name|role|model)\s*:\s*(.*?)\s*$/.exec(line)
    if (!field) continue
    const value = scalar(field[2])
    if (field[1] === "name") name = value || fileName
    else if (field[1] === "role") explicitRole = value
    else model = value
  }

  const role = roleName(explicitRole) ?? (model?.startsWith("@") ? roleName(model) : undefined)
  return name && role ? { name, role } : undefined
}

/** Candidate locations in low-to-high precedence order. */
export function agentRoleDirectories(projectDirectory: string, homeDirectory = homedir()): string[] {
  const configDirectory = process.env.XDG_CONFIG_HOME || join(homeDirectory, ".config")
  return [
    join(configDirectory, "opencode", "agents"),
    join(configDirectory, ".agents"),
    join(configDirectory, ".agents", "agents"),
    join(homeDirectory, ".agents"),
    join(homeDirectory, ".agents", "agents"),
    join(projectDirectory, ".agents"),
    join(projectDirectory, ".agents", "agents"),
    join(projectDirectory, ".opencode", "agents"),
  ].filter((directory, index, all) => all.indexOf(directory) === index)
}

async function markdownFiles(directory: string): Promise<string[]> {
  try {
    const entries = await readdir(directory, { withFileTypes: true })
    return entries
      .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".md"))
      .map((entry) => entry.name)
      .sort()
  } catch {
    return []
  }
}

export async function loadAgentRoleAliases(
  directories: readonly string[],
  roles?: ReadonlySet<string>,
): Promise<Record<string, string>> {
  const aliases: Record<string, string> = Object.create(null)
  for (const directory of directories) {
    for (const file of await markdownFiles(directory)) {
      let alias: AgentRoleAlias | undefined
      try {
        alias = parseAgentRoleFrontmatter(await readFile(join(directory, file), "utf8"), parse(file).name)
      } catch {
        continue
      }
      if (!alias || (roles && !roles.has(alias.role))) continue
      aliases[alias.name] = alias.role
    }
  }
  return aliases
}

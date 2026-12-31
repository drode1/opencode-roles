import { expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { loadAgentRoleAliases, parseAgentRoleFrontmatter } from "../src/agent-roles"

test("parses a role alias from model frontmatter and accepts explicit role", () => {
  expect(parseAgentRoleFrontmatter([
    "---",
    "name: reviewer",
    "model: \"@review\"",
    "---",
    "# Reviewer",
  ].join("\n"))).toEqual({ name: "reviewer", role: "review" })

  expect(parseAgentRoleFrontmatter([
    "---",
    "name: fixer",
    "model: anthropic/claude-sonnet",
    "role: \"@implement\"",
    "---",
  ].join("\n"))).toEqual({ name: "fixer", role: "implement" })

  expect(parseAgentRoleFrontmatter("---\nname: checker\nmodel: '@review' # not \"@light\"\n---\n")).toEqual({ name: "checker", role: "review" })
  expect(parseAgentRoleFrontmatter("---\nname: concrete\nmodel: anthropic/claude-sonnet\n---\n")).toBeUndefined()
  expect(parseAgentRoleFrontmatter("# no frontmatter\nmodel: \"@review\"\n")).toBeUndefined()
})

test("loads aliases in precedence order and ignores unknown or nested agents", async () => {
  const root = await mkdtemp(join(tmpdir(), "opencode-roles-agent-"))
  const globalDirectory = join(root, "global")
  const projectDirectory = join(root, "project")
  await mkdir(globalDirectory, { recursive: true })
  await mkdir(join(projectDirectory, "nested"), { recursive: true })
  try {
    await writeFile(join(globalDirectory, "duplicate.md"), "---\nname: duplicate\nmodel: '@review'\n---\n")
    await writeFile(join(globalDirectory, "ignored.md"), "---\nname: ignored\nmodel: '@missing'\n---\n")
    await writeFile(join(projectDirectory, "duplicate.md"), "---\nname: duplicate\nmodel: '@light'\n---\n")
    await writeFile(join(projectDirectory, "nested", "nested.md"), "---\nname: nested\nmodel: '@light'\n---\n")
    await writeFile(join(projectDirectory, "unnamed.md"), "---\nmodel: '@light'\n---\n")
    await writeFile(join(projectDirectory, "concrete.md"), "---\nname: concrete\nmodel: anthropic/claude-sonnet\n---\n")

    const aliases = await loadAgentRoleAliases([globalDirectory, projectDirectory], new Set(["light", "review"]))
    expect(Object.fromEntries(Object.entries(aliases))).toEqual({ duplicate: "light", unnamed: "light" })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

const { test } = require("node:test")
const assert = require("node:assert/strict")
const { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } = require("node:fs")
const { spawnSync } = require("node:child_process")
const { tmpdir } = require("node:os")
const { join, resolve } = require("node:path")

const manifest = resolve(__dirname, "../.deploy/version-manifest.py")

test("release manifest bumps every version field and accepts only its matching v-tag", () => {
  const root = mkdtempSync(join(tmpdir(), "roles-release-"))
  const config = {
    version: "0.5.0",
    files: [
      { path: "package.json", field: "version" },
      { path: "package-lock.json", field: "version" },
      { path: "package-lock.json", field: 'packages[""].version' },
      { path: "plugins/roles/plugin.toml", field: "version" },
    ],
    artifacts: [],
  }
  mkdirSync(join(root, "plugins/roles"), { recursive: true })
  writeFileSync(join(root, ".version-bump.json"), JSON.stringify(config))
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "roles", version: "0.5.0" }))
  writeFileSync(join(root, "package-lock.json"), JSON.stringify({
    name: "roles",
    version: "0.5.0",
    lockfileVersion: 3,
    requires: true,
    packages: { "": { name: "roles", version: "0.5.0" } },
  }))
  writeFileSync(join(root, "plugins/roles/plugin.toml"), 'id = "roles"\nversion = "0.5.0"\n')

  const run = (mode, value = "") => spawnSync("python3", [manifest, mode, root, join(root, ".version-bump.json"), value], { encoding: "utf8" })
  try {
    const bumped = run("bump", "0.5.1")
    assert.equal(bumped.status, 0, bumped.stderr || bumped.stdout)
    assert.equal(JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version, "0.5.1")
    const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"))
    assert.equal(lock.version, "0.5.1")
    assert.equal(lock.packages[""].version, "0.5.1")
    assert.match(readFileSync(join(root, "plugins/roles/plugin.toml"), "utf8"), /^version = "0\.5\.1"$/m)

    const matchingTag = run("check", "v0.5.1")
    assert.equal(matchingTag.status, 0, matchingTag.stderr || matchingTag.stdout)
    assert.match(matchingTag.stdout, /v0\.5\.1/)
    assert.notEqual(run("check", "0.5.1").status, 0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

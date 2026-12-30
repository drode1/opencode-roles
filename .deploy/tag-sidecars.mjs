// OpenCode installs a Git plugin without building it, so the commit that a release
// tag points to must already hold the sidecars.
//
//   node .deploy/tag-sidecars.mjs build   build the sidecars this machine can build and stage them
//   node .deploy/tag-sidecars.mjs check   fail if one is not staged or is older than the Rust sources
//
// macOS builds both platforms. Linux builds only linux-x64: the macOS one needs a Mac.
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { chmodSync, copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const crate = "."
const binary = "opencode-roles-sidecar"
const root = dirname(dirname(fileURLToPath(import.meta.url)))
const platforms = {
  "darwin-arm64": { target: "aarch64-apple-darwin", header: "cffaedfe0c000001" },
  // A static binary: it needs no C toolchain on the Mac and no particular glibc on the user's machine.
  "linux-x64": { target: "x86_64-unknown-linux-musl", header: "7f454c46", linker: "rust-lld" },
}
const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" })
const sidecar = (platform) => `dist/sidecar/${platform}/${binary}`
const stamp = (platform) => `dist/sidecar/${platform}/SOURCES.sha256`

function sourceHash() {
  const files = git("ls-files", "-z", "--", "src/*.rs", "Cargo.toml", "Cargo.lock", "rust-toolchain.toml").split("\0").filter(Boolean).sort()
  const hash = createHash("sha256")
  for (const file of files) hash.update(`${file}\0`).update(readFileSync(join(root, file))).update("\0")
  return hash.digest("hex")
}

function build() {
  const names = process.platform === "darwin" ? Object.keys(platforms) : ["linux-x64"]
  const manifest = join(root, crate, "Cargo.toml")
  const metadata = JSON.parse(execFileSync("cargo", ["metadata", "--no-deps", "--format-version", "1", "--manifest-path", manifest],
    { cwd: root, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }))
  for (const platform of names) {
    const { target, linker } = platforms[platform]
    execFileSync("rustup", ["target", "add", target], { cwd: root, stdio: "inherit" })
    const env = { ...process.env }
    if (linker) env[`CARGO_TARGET_${target.toUpperCase().replaceAll("-", "_")}_LINKER`] = linker
    execFileSync("cargo", ["build", "--release", "--locked", "--target", target, "--manifest-path", manifest, "--bin", binary],
      { cwd: root, env, stdio: "inherit" })
    const destination = join(root, sidecar(platform))
    mkdirSync(dirname(destination), { recursive: true })
    // macOS kills a program whose file was overwritten in place after a run.
    rmSync(destination, { force: true })
    copyFileSync(join(metadata.target_directory, target, "release", binary), destination)
    chmodSync(destination, 0o755)
    writeFileSync(join(root, stamp(platform)), `${sourceHash()}\n`)
    git("add", "--force", "--", sidecar(platform), stamp(platform))
  }
}

function check() {
  const expected = sourceHash()
  const problems = []
  for (const [platform, { header }] of Object.entries(platforms)) {
    const [mode, object] = git("ls-files", "--stage", "--", sidecar(platform)).split(" ")
    if (!object) {
      problems.push(`${sidecar(platform)} is not in Git`)
      continue
    }
    if (mode !== "100755") problems.push(`${sidecar(platform)} is not executable in Git`)
    const bytes = execFileSync("git", ["cat-file", "blob", object], { cwd: root, maxBuffer: 256 * 1024 * 1024 })
    if (!bytes.toString("hex", 0, 8).startsWith(header)) problems.push(`${sidecar(platform)} is built for another platform`)
    let recorded = ""
    try {
      recorded = git("cat-file", "blob", `:${stamp(platform)}`).trim()
    } catch {
      // Reported below as an outdated sidecar.
    }
    if (recorded !== expected) problems.push(`${sidecar(platform)} is older than the Rust sources`)
  }
  if (!problems.length) return
  console.error([...problems, "On a Mac run: node .deploy/tag-sidecars.mjs build, then commit the staged files."].join("\n"))
  process.exit(1)
}

if (process.argv[2] === "build") build()
else if (process.argv[2] === "check") check()
else throw new Error("usage: tag-sidecars.mjs build|check")

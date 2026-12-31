import { accessSync, constants } from "node:fs"
import { spawn } from "node:child_process"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { createInterface } from "node:readline"

const PROTOCOL = "v1"
// The core only computes. No answer in this time means it is stuck.
const REQUEST_LIMIT_MS = 5_000
let selectedSidecar: string | undefined
let client: SidecarClient | undefined

function executableName() {
  return process.platform === "win32" ? "opencode-roles-sidecar.exe" : "opencode-roles-sidecar"
}

function sidecarPath() {
  const configured = process.env.OPENCODE_ROLES_SIDECAR?.trim()
  if (configured) return configured
  const here = dirname(fileURLToPath(import.meta.url))
  const root = dirname(here)
  const executable = executableName()
  const candidates = [
    join(here, "sidecar", `${process.platform}-${process.arch}`, executable),
    join(root, "dist", "sidecar", `${process.platform}-${process.arch}`, executable),
    join(root, "target", "release", executable),
    join(root, "target", "debug", executable),
  ]
  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.X_OK)
      return candidate
    } catch {
      // Continue with the next packaged or local build.
    }
  }
  throw new Error("OpenCode Roles Rust sidecar is unavailable; install a package with its platform binary")
}

function resolveSidecarPath() {
  if (!selectedSidecar) selectedSidecar = sidecarPath()
  return selectedSidecar
}

function encode(value: unknown) {
  return Buffer.from(String(value ?? ""), "utf8").toString("base64")
}

function decode(value: string) {
  return Buffer.from(value, "base64").toString("utf8")
}

class SidecarClient {
  private readonly child
  private readonly lines
  private pending: { command: string; timer: ReturnType<typeof setTimeout>; resolve: (value: string[] | null) => void; reject: (error: unknown) => void } | undefined
  private queue: Promise<unknown> = Promise.resolve()
  private errorText = ""
  dead = false

  constructor(executable: string) {
    this.child = spawn(executable, [], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true })
    this.lines = createInterface({ input: this.child.stdout })
    this.lines.on("line", (line) => this.onLine(line))
    this.child.stderr.setEncoding("utf8").on("data", (text: string) => {
      this.errorText = (this.errorText + text).slice(-2048)
    })
    this.child.stdin.on("error", () => {
      // The exit handler reports why the sidecar stopped reading.
    })
    this.child.on("error", (error) => {
      this.dead = true
      this.fail(error)
    })
    this.child.on("exit", (code, signal) => {
      this.dead = true
      this.fail(new Error(this.errorText || `Roles sidecar exited (${code ?? signal ?? "unknown"})`))
    })
    // An idle process must not keep OpenCode running; while one is asked, the timer does.
    this.child.unref()
    for (const stream of [this.child.stdin, this.child.stdout, this.child.stderr]) {
      (stream as unknown as { unref?(): void }).unref?.()
    }
  }

  private onLine(line: string) {
    const pending = this.pending
    if (!pending) return
    clearTimeout(pending.timer)
    this.pending = undefined
    try {
      const parts = line.split("\t")
      if (parts[0] !== PROTOCOL) throw new Error("Roles sidecar returned an unsupported protocol")
      if (parts[1] === "error") {
        throw new Error(decode(parts[2] ?? "") || "Roles sidecar rejected the request")
      }
      if (parts[1] === "none") {
        if (parts[2] !== pending.command || parts.length !== 3) throw new Error("Roles sidecar returned an invalid empty response")
        pending.resolve(null)
        return
      }
      if (parts[1] !== "ok" || parts[2] !== pending.command) {
        throw new Error("Roles sidecar returned an invalid response status")
      }
      pending.resolve(parts.slice(3).map(decode))
    } catch (error) {
      pending.reject(error)
    }
  }

  private fail(error: unknown) {
    const pending = this.pending
    this.pending = undefined
    clearTimeout(pending?.timer)
    pending?.reject(error)
  }

  call(command: string, fields: string[]) {
    const run = () => this.perform(command, fields)
    const result = this.queue.then(run, run)
    this.queue = result.catch(() => {})
    return result
  }

  private perform(command: string, fields: string[]): Promise<string[] | null> {
    if (this.dead) return Promise.reject(new Error("Roles sidecar is closed"))
    const request = [PROTOCOL, command, ...fields].join("\t") + "\n"
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.close(new Error(`Roles sidecar did not answer ${command} in time`)), REQUEST_LIMIT_MS)
      this.pending = { command, timer, resolve, reject }
      this.child.stdin.write(request)
    })
  }

  finish() {
    void this.queue.then(() => this.close())
  }

  close(reason = new Error("Roles sidecar closed")) {
    if (this.dead) return
    this.dead = true
    this.fail(reason)
    this.lines.close()
    this.child.kill()
  }
}

function ensureClient() {
  // One that stopped is started again, so a crash does not end model fallback until OpenCode restarts.
  if (!client || client.dead) client = new SidecarClient(resolveSidecarPath())
  return client
}

async function call(command: string, fields: string[]) {
  return ensureClient().call(command, fields)
}

/** Stops the process after the calls it already has. Another location that still works starts its own. */
export function releaseSidecar() {
  client?.finish()
  client = undefined
}

export async function selectModel(args: string, input: string): Promise<{ providerID: string; id: string; variant?: string } | undefined> {
  const values = await call("select", [encode(args), encode(input)])
  if (values === null) return
  if (values.length !== 1 || !values[0]) throw new Error("Roles sidecar returned an invalid model selection")
  const [selector, variant] = values[0].split("#", 2)
  const slash = selector.indexOf("/")
  if (slash <= 0 || slash === selector.length - 1) throw new Error("Roles sidecar returned an invalid model reference")
  return { providerID: selector.slice(0, slash), id: selector.slice(slash + 1), ...(variant ? { variant } : {}) }
}

export async function fallbackDecision(
  error: { type: string; status?: number; message?: string; response?: { body?: string } },
  retry: boolean,
  retryAfterMs: number | undefined,
) {
  const status = Number.isInteger(error.status) && error.status! >= 0 && error.status! <= 65535 ? String(error.status) : ""
  const values = await call("fallback", [
    encode(error.type),
    status,
    encode(error.message),
    encode(error.response?.body),
    String(Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.floor(retryAfterMs ?? 0)))),
    retry ? "1" : "0",
  ])
  if (values === null || values.length !== 2) throw new Error("Roles sidecar returned an invalid fallback decision")
  const cooldownMs = Number(values[1])
  if (!Number.isSafeInteger(cooldownMs) || cooldownMs < 0) throw new Error("Roles sidecar returned an invalid fallback delay")
  return { error: values[0] || undefined, cooldownMs }
}

process.once("exit", () => client?.close())

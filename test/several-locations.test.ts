import { execFileSync } from "node:child_process"
import { expect, mock, spyOn, test } from "bun:test"
import plugin from "../dist/server.mjs"

mock.module("@opencode/plugin/rpc", () => ({ Rpc: { define: (definition: unknown) => definition } }))

const sessionID = "ses_1"
const roles = { default: ["p/a", "p/b"], light: ["p/b", "p/c"] }

/** One session of /one and one storage, seen by the plugin of every open location, as in OpenCode. */
function openCode() {
  const values = new Map<string, any>()
  const switches: string[] = []
  const session = {
    agent: "build", model: { providerID: "p", id: "a" }, outcome: "",
    location: { directory: "/one" }, time: { busy: 1, idle: 2 },
  }
  const streams: ((event: unknown) => void)[] = []
  return {
    values, switches, session,
    async open(directory: string, options: Record<string, unknown> = {}) {
      const queue: unknown[] = []
      let wake = () => {}
      streams.push((event) => { queue.push(event); wake() })
      const hooks: Record<string, any> = {}
      let handlers: any
      const dispose = await plugin.setup({
        options: { roles, ...options },
        location: { directory },
        agent: { get: async () => ({ data: { model: session.model } }) },
        model: { list: async () => ({
          data: ["a", "b", "c"].map((id) => ({ providerID: "p", id, enabled: true, status: "active", variants: [] })),
        }) },
        event: { subscribe: async function* () {
          while (true) {
            while (queue.length) yield queue.shift()
            await new Promise<void>((resolve) => { wake = resolve })
          }
        } },
        rpc: { register: async (_: unknown, registered: unknown) => {
          handlers = registered
          return { events: { emit: async () => {} } }
        } },
        storage: {
          get: async (key: string) => structuredClone(values.get(key)),
          set: async (key: string, value: unknown) => { values.set(key, value) },
          remove: async (key: string) => { values.delete(key) },
          scan: async () => ({ entries: [] }),
        },
        session: {
          get: async () => structuredClone(session),
          switchModel: async ({ model }: { model: typeof session.model }) => {
            // The other location is always the slower one.
            await Bun.sleep(directory === "/one" ? 1 : 30)
            switches.push(`${directory} ${model.id}`)
            session.model = model
          },
          hook: async (name: string, hook: unknown) => { hooks[name] = hook },
        },
        command: { transform: async () => {} },
      })
      return { dispose, hooks, rpc: (method: string, input: unknown) => handlers[method](input, {}) }
    },
    async emit(type: string, data: Record<string, unknown> = {}) {
      const event = { type, created: Date.now(), location: { directory: "/one" }, data: { sessionID, ...data } }
      for (const push of streams) push(event)
      await Bun.sleep(15)
    },
  }
}

test("another location does not undo a role chosen right after a one-shot turn", async () => {
  const host = openCode()
  const one = await host.open("/one")
  const two = await host.open("/two")
  await one.hooks.prompt({ sessionID, prompt: { text: "@light do it" } })
  await host.emit("session.execution.succeeded")
  expect(host.session.model.id).toBe("a")
  await one.rpc("select", { sessionID, role: "light" })
  await Bun.sleep(80)
  expect(host.switches).toEqual(["/one b", "/one a", "/one b"])
  expect(host.values.get(sessionID)).toMatchObject({ role: "light", model: "p/b" })
  one.dispose()
  two.dispose()
})

test("fallback turned off in one location is off in the others", async () => {
  const host = openCode()
  const one = await host.open("/one")
  const two = await host.open("/two")
  await two.rpc("setFallback", { enabled: false, revert: "never" })
  host.session.outcome = "failed"
  const failTurn = async () => {
    await host.emit("session.step.started", { model: host.session.model })
    await host.emit("session.execution.failed", { error: { type: "provider.quota" } })
  }
  await failTurn()
  expect(host.session.model.id).toBe("a")
  await two.rpc("setFallback", { enabled: true, revert: "never" })
  await failTurn()
  expect(host.session.model.id).toBe("b")
  one.dispose()
  two.dispose()
})

test("a deleted session leaves nothing in the storage, with fallback off too", async () => {
  for (const fallback of [true, false]) {
    const host = openCode()
    const one = await host.open("/one", { fallback })
    await one.rpc("select", { sessionID, role: "light" })
    expect(host.values.size).toBe(1)
    await host.emit("session.deleted")
    expect(host.values.size).toBe(0)
    one.dispose()
  }
})

test("an error Roles cannot classify leaves OpenCode's own retry", async () => {
  const host = openCode()
  const one = await host.open("/one")
  const event = { sessionID, model: host.session.model, error: { type: "provider.unknown", status: 0.5, retryAfterMs: 1e300 }, decision: { retry: true, delay: 7 } }
  await one.hooks.retry(event)
  expect(event.decision).toEqual({ retry: true, delay: 7 })
  one.dispose()
})

const sidecars = () => execFileSync("ps", ["-A", "-o", "ppid=,args="], { encoding: "utf8" }).split("\n")
  .filter((line) => Number.parseInt(line) === process.pid && line.includes("opencode-roles-sidecar")).length

test("the sidecar stops with the plugin and never fails another location", async () => {
  const warn = spyOn(console, "warn").mockImplementation(() => {})
  const host = openCode()
  const one = await host.open("/one")
  const two = await host.open("/two")
  const pending = one.rpc("select", { sessionID, role: "light" })
  two.dispose()
  await pending
  await one.rpc("select", { sessionID, role: "default" })
  expect(host.session.model.id).toBe("a")
  expect(sidecars()).toBe(1)
  one.dispose()
  await Bun.sleep(100)
  expect(sidecars()).toBe(0)
  expect(warn).not.toHaveBeenCalled()
  warn.mockRestore()
})

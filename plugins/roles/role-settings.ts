export interface Role {
  name: string
  models: string[]
  fallback: string[]
}
export interface Overview {
  roles: Role[]
  session?: { role?: string }
}
/** The server and folder whose plugins answer. */
export interface Location {
  server: string
  directory?: string
}

// A location starts its server plugins lazily and their RPC answers 400 until then; /api/plugin lists the started ones.
async function waitForPlugin(server: ServerService, options: Location) {
  const path =
    "/api/plugin" +
    (options.directory ? "?location%5Bdirectory%5D=" + encodeURIComponent(options.directory) : "")
  for (let attempt = 0; attempt < 60; attempt++) {
    const response = await server.RequestAsync("GET", path, undefined, options)
    const plugins = response.json?.data
    if (!response.ok || !Array.isArray(plugins) || plugins.some((p: { id?: string }) => p.id === "roles"))
      return
    await new Promise((resolve) => setTimeout(() => resolve(undefined), 250))
  }
}

export async function rpc(
  server: ServerService,
  method: "overview" | "select",
  input: { sessionID?: string; role?: string },
  options: Location = { server: "local" },
): Promise<Overview> {
  const request = () => server.RequestAsync("POST", "/api/rpc/roles.settings/" + method, { input }, options)
  if (method === "overview") await waitForPlugin(server, options)
  let response = await request()
  if (method === "overview")
    for (const ms of [100, 250, 500, 1000, 2000]) {
      if (response.ok || response.json?.type !== "rpc.unavailable") break
      await new Promise((resolve) => setTimeout(() => resolve(undefined), ms))
      response = await request()
    }
  const snapshot = response.json?.output
  if (!response.ok || !Array.isArray(snapshot?.roles)) throw Error("roles.settings/" + method)
  return snapshot
}

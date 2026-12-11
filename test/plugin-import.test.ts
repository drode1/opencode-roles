import { expect, test } from "bun:test"

test("built plugin entrypoint can be imported without an OpenCode runtime", async () => {
  const plugin = await import("../dist/server.mjs")

  expect(typeof plugin.default.setup).toBe("function")
})

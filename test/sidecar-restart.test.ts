import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test } from "bun:test"

test("model fallback works again after the sidecar stops", async () => {
  const root = await mkdtemp(join(tmpdir(), "opencode-roles-sidecar-"))
  const executable = join(root, "sidecar")
  // Answers one request and exits.
  await writeFile(executable, `#!/bin/sh
read line
printf 'v1\\tok\\tfallback\\t%s\\t%s\\n' "$(printf provider.quota | base64)" "$(printf 5 | base64)"
`)
  await chmod(executable, 0o755)
  // A separate process keeps the stand-in away from the other tests.
  const script = `
    const { fallbackDecision } = await import(${JSON.stringify(join(import.meta.dir, "../src/sidecar.ts"))})
    const ask = () => fallbackDecision({ type: "provider.unknown" }, false, undefined)
    console.log(JSON.stringify(await ask()))
    await Bun.sleep(300)
    console.log(JSON.stringify(await ask()))`
  try {
    const child = Bun.spawn([process.execPath, "-e", script], { env: { ...process.env, OPENCODE_ROLES_SIDECAR: executable }, stdout: "pipe" })
    const output = await new Response(child.stdout).text()
    expect(output.trim().split("\n")).toEqual(Array(2).fill('{"error":"provider.quota","cooldownMs":5}'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

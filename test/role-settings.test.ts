import { expect, test } from "bun:test"
import {
  RoleSettings,
  parseModel,
  type RoleCatalogModel,
  type RoleSettingsStorage,
} from "../src/features/roles/role-settings.ts"

test("explicit model choices persist without changing the configured role fallback", async () => {
  const values = new Map<string, unknown>()
  const storage: RoleSettingsStorage = {
    async get(key) {
      return values.get(key)
    },
    async set(key, value) {
      values.set(key, value)
    },
    async remove(key) {
      values.delete(key)
    },
  }
  const configured = {
    reviewer: ["openai/gpt-5", "openai/gpt-4.1"],
  }
  const catalog: RoleCatalogModel[] = [
    { providerID: "anthropic", id: "claude", enabled: true, status: "active", variants: [] },
  ]

  const settings = await RoleSettings.load(configured, storage)
  await settings.setModels("reviewer", ["anthropic/claude"], catalog)
  const reloaded = await RoleSettings.load(configured, storage)

  expect(reloaded.available("reviewer")).toEqual(["anthropic/claude"])
  expect(reloaded.configuredChain("reviewer")).toEqual(["openai/gpt-5", "openai/gpt-4.1"])
  expect(reloaded.snapshot().roles).toEqual([
    {
      name: "reviewer",
      models: ["anthropic/claude"],
      fallback: ["openai/gpt-5", "openai/gpt-4.1"],
      overridden: true,
    },
  ])
})

test("a provider role id starting with @ parses without the catalog, a tagged model id does not", () => {
  expect(parseModel("omp/@slow")?.reference).toBe("omp/@slow")
  expect(parseModel("omp/@slow:high")?.reference).toBe("omp/@slow#high")
  expect(parseModel("other/model@release")).toBeUndefined()
})

test("reordering persists as an override and reset restores configured order", async () => {
  const values = new Map<string, unknown>()
  const storage: RoleSettingsStorage = {
    async get(key) { return values.get(key) },
    async set(key, value) { values.set(key, value) },
    async remove(key) { values.delete(key) },
  }
  const settings = await RoleSettings.load({ developer: ["p/a"], reviewer: ["p/b"] }, storage)

  await settings.reorder(["reviewer", "developer"])
  expect(settings.names()).toEqual(["reviewer", "developer"])
  expect(values.get("role-settings")).toEqual({
    order: ["reviewer", "developer"],
    models: {},
  })

  await settings.reset()
  expect(settings.names()).toEqual(["developer", "reviewer"])
  expect(values.has("role-settings")).toBe(false)
})

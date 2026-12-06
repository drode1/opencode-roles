import { describe, expect, test } from "bun:test"
import {
  RoleSettings,
  RoleSettingsError,
  ROLE_SETTINGS_KEY,
  modelOptions,
  roleOrderAfterDrop,
  type RoleCatalogModel,
  type RoleSettingsStorage,
} from "../role-settings.ts"

const configured = {
  review: ["cursor/grok:high", "openai/gpt:high", "cursor/disabled:off"],
  fixer: ["openai/gpt:high", "cursor/composer:off"],
}

const catalog: RoleCatalogModel[] = [
  { providerID: "cursor", id: "grok", enabled: true, status: "active", variants: [{ id: "high" }, { id: "max" }] },
  { providerID: "openai", id: "gpt", enabled: true, status: "active", variants: [{ id: "high" }] },
  { providerID: "cursor", id: "composer", enabled: true, status: "active", variants: [{ id: "off" }] },
  { providerID: "cursor", id: "disabled", enabled: false, status: "active", variants: [] },
  { providerID: "cursor", id: "disabled-new", enabled: false, status: "active", variants: [] },
  { providerID: "cursor", id: "other", enabled: true, status: "active", variants: [] },
  { providerID: "provider-a", id: "shared", enabled: true, status: "active", variants: [{ id: "high" }] },
  { providerID: "provider-b", id: "shared", enabled: true, status: "active", variants: [] },
  { providerID: "openrouter", id: "org/model", enabled: true, status: "active", variants: [{ id: "free" }] },
  { providerID: "openrouter", id: "org/model:free", enabled: true, status: "active", variants: [] },
  { providerID: "other", id: "model@release", enabled: true, status: "active", variants: [] },
]

function memoryStorage(initial?: unknown) {
  const values = new Map<string, unknown>()
  if (initial !== undefined) values.set(ROLE_SETTINGS_KEY, initial)
  const storage: RoleSettingsStorage & { values: Map<string, unknown> } = {
    values,
    get: async (key) => values.get(key),
    set: async (key, value) => {
      values.set(key, value)
    },
    remove: async (key) => {
      values.delete(key)
    },
  }
  return storage
}

async function settings(storage: RoleSettingsStorage = memoryStorage()) {
  return RoleSettings.load(configured, storage)
}

describe("role settings", () => {
  test("dropping a role moves it into the target position without swapping the other rows", () => {
    const order = ["default", "slow", "review", "fixer"]
    expect(roleOrderAfterDrop(order, "default", "review")).toEqual(["slow", "review", "default", "fixer"])
    expect(roleOrderAfterDrop(order, "fixer", "slow")).toEqual(["default", "fixer", "slow", "review"])
    expect(order).toEqual(["default", "slow", "review", "fixer"])
  })

  test("dropping on the same or a missing row does not save a new order", () => {
    const order = ["default", "review"]
    expect(roleOrderAfterDrop(order, "review", "review")).toBeUndefined()
    expect(roleOrderAfterDrop(order, "missing", "review")).toBeUndefined()
    expect(roleOrderAfterDrop(order, "review", "missing")).toBeUndefined()
  })

  test("uses configured roles and models when nothing is saved", async () => {
    const roles = await settings()
    expect(roles.order()).toEqual(["review", "fixer"])
    expect(roles.snapshot()).toEqual({
      defaults: true,
      fallbackEnabled: true,
      fallbackRevert: "cooldown-expiry",
      roles: [
        { name: "review", models: configured.review, fallback: configured.review, overridden: false },
        { name: "fixer", models: configured.fixer, fallback: configured.fixer, overridden: false },
      ],
    })
  })

  test("reorders roles without changing available models or the configured fallback", async () => {
    const storage = memoryStorage()
    const roles = await settings(storage)
    await roles.reorder(["fixer", "review"])
    expect(roles.order()).toEqual(["fixer", "review"])
    expect(roles.available("review")).toEqual(configured.review)
    expect(roles.configuredChain("review")).toEqual(configured.review)
    expect(roles.configuredChain("fixer")).toEqual(configured.fixer)

    const restarted = await settings(storage)
    expect(restarted.order()).toEqual(["fixer", "review"])
    expect(restarted.available("review")).toEqual(configured.review)
    expect(restarted.configuredChain("review")).toEqual(configured.review)
  })

  test("changes available models of one role and leaves the other role alone", async () => {
    const storage = memoryStorage()
    const roles = await settings(storage)
    const changed = await roles.setModels("review", ["provider-a/shared:high", "provider-b/shared"], catalog)
    expect(changed.removed).toEqual(["cursor/grok:high", "openai/gpt:high", "cursor/disabled:off"])
    expect(roles.available("review")).toEqual(["provider-a/shared:high", "provider-b/shared"])
    expect(roles.configuredChain("review")).toEqual(configured.review)
    expect(roles.available("fixer")).toEqual(configured.fixer)
    expect(roles.snapshot().roles.find(({ name }) => name === "review")).toEqual({
      name: "review",
      models: ["provider-a/shared:high", "provider-b/shared"],
      fallback: configured.review,
      overridden: true,
    })

    const restarted = await settings(storage)
    expect(restarted.available("review")).toEqual(["provider-a/shared:high", "provider-b/shared"])
    expect(restarted.configuredChain("review")).toEqual(configured.review)
    expect(restarted.available("fixer")).toEqual(configured.fixer)
    expect(restarted.snapshot().defaults).toBe(false)
  })

  test("editing available models never rewrites the configured fallback", async () => {
    const roles = await settings()
    await roles.setModels("review", ["cursor/other"], catalog)
    expect(roles.available("review")).toEqual(["cursor/other"])
    expect(roles.configuredChain("review")).toEqual(configured.review)
    await roles.setModels("review", [...configured.review], catalog)
    expect(roles.available("review")).toEqual(configured.review)
    expect(roles.configuredChain("review")).toEqual(configured.review)
  })

  test("rejects an order that is not every role exactly once", async () => {
    const storage = memoryStorage()
    const roles = await settings(storage)
    for (const order of [[], ["review"], ["review", "review"], ["review", "missing"], ["review", "fixer", "extra"]]) {
      await expect(roles.reorder(order)).rejects.toThrow(RoleSettingsError)
    }
    expect(storage.values.size).toBe(0)
    expect(roles.order()).toEqual(["review", "fixer"])
  })

  test("rejects an empty, malformed, duplicate, or unknown model chain", async () => {
    const storage = memoryStorage()
    const roles = await settings(storage)
    for (const models of [[], [""], ["missing"], ["/model"], ["provider/"], ["provider/model", "provider/model"]]) {
      await expect(roles.setModels("review", models, catalog)).rejects.toThrow(RoleSettingsError)
    }
    await expect(roles.setModels("review", ["unknown/model"], catalog)).rejects.toThrow(RoleSettingsError)
    await expect(roles.setModels("review", ["cursor/disabled-new"], catalog)).rejects.toThrow(RoleSettingsError)
    expect(storage.values.size).toBe(0)
    expect(roles.available("review")).toEqual(configured.review)
  })

  test("allows unchanged configured references while they are disabled", async () => {
    const roles = await settings()
    await expect(roles.setModels("review", ["cursor/disabled:off"], catalog)).resolves.toEqual({
      removed: ["cursor/grok:high", "openai/gpt:high"],
    })
    expect(roles.available("review")).toEqual(["cursor/disabled:off"])
    expect(roles.configuredChain("review")).toEqual(configured.review)
  })

  test("allows editing the list when an unchanged variant disappeared from the catalog", async () => {
    const storage = memoryStorage()
    const defaults = { review: ["cursor/grok:retired", "cursor/grok:high"] }
    const roles = await RoleSettings.load(defaults, storage)
    const edited = ["cursor/grok:retired", "cursor/other"]
    await roles.setModels("review", edited, catalog)
    await expect(roles.setModels("review", ["cursor/grok:typo", "cursor/other"], catalog)).rejects.toThrow(RoleSettingsError)
    expect((await RoleSettings.load(defaults, storage)).available("review")).toEqual(edited)
  })

  test("rejects an unknown variant of a configured or catalog model without saving", async () => {
    const storage = memoryStorage()
    const roles = await settings(storage)
    for (const ref of ["cursor/grok:typo", "provider-a/shared:typo", "cursor/disabled:typo", "cursor/other:off"]) {
      await expect(roles.setModels("review", [ref], catalog)).rejects.toThrow(RoleSettingsError)
    }
    expect(storage.values.size).toBe(0)
    expect(roles.available("review")).toEqual(configured.review)
  })

  test("can add a model to a configured list containing distinct variants of one model", async () => {
    const storage = memoryStorage()
    const defaults = { review: ["cursor/grok:high", "cursor/grok:max"] }
    const roles = await RoleSettings.load(defaults, storage)
    const edited = [...defaults.review, "cursor/other"]
    await roles.setModels("review", edited, catalog)
    expect(roles.configuredChain("review")).toEqual(defaults.review)
    expect((await RoleSettings.load(defaults, storage)).available("review")).toEqual(edited)
    await expect(roles.setModels("review", [...edited, "cursor/grok:high"], catalog)).rejects.toThrow(RoleSettingsError)
  })

  test("reports removal of a variant when another variant of the same model remains", async () => {
    const defaults = { review: ["cursor/grok:high", "cursor/grok:max"] }
    const roles = await RoleSettings.load(defaults, memoryStorage())
    await expect(roles.setModels("review", ["cursor/grok:max"], catalog)).resolves.toEqual({
      removed: ["cursor/grok:high"],
    })
  })

  test("preserves a model ID containing a colon through saving and loading", async () => {
    const storage = memoryStorage()
    const roles = await settings(storage)
    await roles.setModels("review", ["openrouter/org/model:free"], catalog)
    expect((await settings(storage)).available("review")).toEqual(["openrouter/org/model:free#"])
  })

  test("preserves a catalog model ID containing an at sign", async () => {
    const storage = memoryStorage()
    const roles = await settings(storage)
    await roles.setModels("review", ["other/model@release"], catalog)
    expect((await settings(storage)).available("review")).toEqual(["other/model@release#"])
  })

  test("preserves legacy variants alongside an explicitly chosen catalog ID", async () => {
    const storage = memoryStorage()
    const defaults = { review: ["openrouter/org/model:free"] }
    const roles = await RoleSettings.load(defaults, storage)
    const edited = [...defaults.review, "openrouter/org/model:free#"]
    await roles.setModels("review", edited, catalog)
    expect((await RoleSettings.load(defaults, storage)).available("review")).toEqual(edited)
  })

  test("does not reinterpret a saved variant when its literal ID appears in the catalog", async () => {
    const storage = memoryStorage()
    const roles = await settings(storage)
    const variant = "openrouter/org/model:free"
    const initialCatalog = catalog.filter(({ id }) => id !== "org/model:free")
    await roles.setModels("review", [variant], initialCatalog)
    await roles.setModels("review", [variant, "cursor/other"], catalog)
    expect((await settings(storage)).available("review")).toEqual([variant, "cursor/other"])
  })

  test("loads and saves roles named like inherited object properties", async () => {
    const storage = memoryStorage()
    const defaults = { constructor: ["cursor/grok:high"], ["__proto__"]: ["cursor/other"] }
    const roles = await RoleSettings.load(defaults, storage)
    expect(roles.available("constructor")).toEqual(defaults.constructor)
    await roles.setModels("__proto__", ["cursor/grok:max"], catalog)
    expect((await RoleSettings.load(defaults, storage)).available("__proto__")).toEqual(["cursor/grok:max"])
  })

  test("keeps same model names from different providers distinct", async () => {
    const roles = await settings()
    await roles.setModels("review", ["provider-a/shared", "provider-b/shared"], catalog)
    expect(roles.available("review")).toEqual(["provider-a/shared", "provider-b/shared"])
  })

  test("offers the exact removed configured variant without resetting the role", () => {
    const options = modelOptions(["cursor/grok:max"], ["cursor/grok:high", "cursor/grok:max"], [
      { providerID: "cursor", id: "grok", name: "Grok" },
    ])
    expect(options.map(({ value }) => value)).toContain("cursor/grok:high")
  })

  test("offers the default model when only a named variant is already listed", () => {
    const options = modelOptions(["cursor/grok:high"], ["cursor/grok", "cursor/grok:high"], [
      { providerID: "cursor", id: "grok", name: "Grok" },
    ])
    expect(options.map(({ value }) => value)).toEqual(["cursor/grok"])
  })

  test("can edit the distinct models of a legacy role without changing its duplicated fallback", async () => {
    const storage = memoryStorage()
    const defaults = { review: ["cursor/grok:high", "cursor/grok:high"] }
    const roles = await RoleSettings.load(defaults, storage)
    const shown = roles.snapshot().roles[0].models
    expect(shown).toEqual(["cursor/grok:high"])
    await roles.setModels("review", [...shown, "cursor/other"], catalog, shown)
    await roles.setModels("review", ["cursor/other"], catalog, [...shown, "cursor/other"])
    expect((await RoleSettings.load(defaults, storage)).available("review")).toEqual(["cursor/other"])
    expect(roles.configuredChain("review")).toEqual(defaults.review)
  })

  test("keeps off and an unavailable named none variant distinct while editing", async () => {
    const storage = memoryStorage()
    const defaults = { review: ["cursor/composer:none", "cursor/composer:off"] }
    const roles = await RoleSettings.load(defaults, storage)
    const shown = roles.snapshot().roles[0].models
    expect(shown).toEqual(defaults.review)
    await roles.setModels("review", [...shown, "cursor/other"], catalog, shown)
    expect((await RoleSettings.load(defaults, storage)).available("review")).toEqual([...shown, "cursor/other"])
  })

  test("rejects a stale edit from another instance without overwriting the saved list", async () => {
    const storage = memoryStorage()
    const first = await settings(storage)
    const second = await settings(storage)
    const previous = [...configured.review]
    await first.setModels("review", [...previous, "cursor/other"], catalog, previous)
    await expect(second.setModels("review", previous.slice(1), catalog, previous)).rejects.toThrow(/changed in another window/)
    expect((await settings(storage)).available("review")).toEqual([...previous, "cursor/other"])
  })

  test("treats openai-codex and openai as the same provider when checking duplicates", async () => {
    const roles = await settings()
    await expect(roles.setModels("review", ["openai-codex/gpt", "openai/gpt"], catalog)).rejects.toThrow(RoleSettingsError)
  })

  test("reset removes overrides and restores configured defaults", async () => {
    const storage = memoryStorage()
    const roles = await settings(storage)
    await roles.reorder(["fixer", "review"])
    await roles.setModels("fixer", ["cursor/other"], catalog)
    await roles.reset()
    expect(storage.values.size).toBe(0)
    expect(roles.snapshot().defaults).toBe(true)
    expect(roles.order()).toEqual(["review", "fixer"])
    expect(roles.available("fixer")).toEqual(configured.fixer)
    expect(roles.configuredChain("fixer")).toEqual(configured.fixer)

    const restarted = await settings(storage)
    expect(restarted.snapshot().defaults).toBe(true)
    expect(restarted.order()).toEqual(["review", "fixer"])
  })

  test("ignores malformed saved settings without changing defaults", async () => {
    for (const saved of [
      null,
      "broken",
      { order: ["missing", "missing"], models: { review: [] } },
      { order: "review", models: { unknown: ["cursor/model"], fixer: ["bad"] } },
      { models: { review: ["cursor/model", 1] } },
    ]) {
      const roles = await settings(memoryStorage(saved))
      expect(roles.snapshot().defaults).toBe(true)
      expect(roles.order()).toEqual(["review", "fixer"])
      expect(roles.available("review")).toEqual(configured.review)
      expect(roles.configuredChain("review")).toEqual(configured.review)
      expect(roles.available("fixer")).toEqual(configured.fixer)
    }
  })

  test("saving the configured order back leaves no override", async () => {
    const storage = memoryStorage()
    const roles = await settings(storage)
    await roles.reorder(["fixer", "review"])
    await roles.reorder(["review", "fixer"])
    expect(storage.values.size).toBe(0)
    expect(roles.snapshot().defaults).toBe(true)
  })


  test("saves fallback settings and restores the configured defaults", async () => {
    const storage = memoryStorage()
    const roles = await RoleSettings.load(configured, storage, { enabled: true, revert: "cooldown-expiry" })
    expect(roles.fallbackEnabled()).toBe(true)
    expect(roles.fallbackRevert()).toBe("cooldown-expiry")
    expect(roles.snapshot()).toMatchObject({ defaults: true, fallbackEnabled: true, fallbackRevert: "cooldown-expiry" })
    await roles.setFallback({ enabled: false, revert: "never" })
    const restarted = await RoleSettings.load(configured, storage, { enabled: true, revert: "cooldown-expiry" })
    expect(restarted.fallbackEnabled()).toBe(false)
    expect(restarted.fallbackRevert()).toBe("never")
    expect(restarted.snapshot().defaults).toBe(false)
    await restarted.setFallback({ enabled: true, revert: "cooldown-expiry" })
    expect(restarted.snapshot().defaults).toBe(true)
    expect(storage.values.size).toBe(0)
  })
  test("serializes concurrent mutations from two plugin instances", async () => {
    const storage = memoryStorage()
    const first = await settings(storage)
    const second = await settings(storage)
    await Promise.all([
      first.reorder(["fixer", "review"]),
      second.setModels("review", ["cursor/other"], catalog),
    ])
    const restarted = await settings(storage)
    expect(restarted.order()).toEqual(["fixer", "review"])
    expect(restarted.available("review")).toEqual(["cursor/other"])
    expect(restarted.configuredChain("review")).toEqual(configured.review)
  })

  test("refreshes saved state after another instance changes it", async () => {
    const storage = memoryStorage()
    const first = await settings(storage)
    const second = await settings(storage)
    await second.setModels("review", ["cursor/other"], catalog)
    await first.refresh()
    expect(first.available("review")).toEqual(["cursor/other"])
    expect(first.configuredChain("review")).toEqual(configured.review)
  })
})

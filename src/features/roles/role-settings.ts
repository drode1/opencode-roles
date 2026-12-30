export const ROLE_SETTINGS_KEY = "role-settings"

export interface RoleSettingsStorage {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
  remove(key: string): Promise<void>
}

export interface RoleCatalogModel {
  providerID: string
  id: string
  enabled: boolean
  status: string
  variants: readonly { id: string }[]
}

export interface RoleSetting {
  name: string
  models: string[]
  fallback: string[]
  overridden: boolean
}

export type FallbackRevertPolicy = "cooldown-expiry" | "never"

export interface FallbackDefaults {
  enabled: boolean
  revert: FallbackRevertPolicy
  revertDelayMs?: number
}

export const defaultRevertDelayMs = 5 * 60_000

export function isRevertDelay(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0
}

export interface RoleSettingsSnapshot {
  defaults: boolean
  fallbackEnabled: boolean
  fallbackRevert: FallbackRevertPolicy
  fallbackRevertDelayMs: number
  roles: RoleSetting[]
}

const defaultFallback: FallbackDefaults = { enabled: true, revert: "cooldown-expiry" }

export interface SetModelsResult {
  removed: string[]
}

export type RoleSettingsErrorCode = "invalid_order" | "invalid_models" | "unknown_model" | "unknown_role" | "stale_models"

export class RoleSettingsError extends Error {
  constructor(readonly code: RoleSettingsErrorCode, message: string) {
    super(message)
    this.name = "RoleSettingsError"
  }
}

interface SavedSettings {
  order?: string[]
  models: Record<string, string[]>
  fallbackEnabled?: boolean
  fallbackRevert?: FallbackRevertPolicy
  fallbackRevertDelayMs?: number
}

interface ParsedModel {
  value: string
  key: string
  reference: string
  variant?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function catalogKey(providerID: string, id: string): string {
  return `${providerID === "openai-codex" ? "openai" : providerID}/${id}`
}

export function parseModel(value: string, known?: ReadonlySet<string>): ParsedModel | undefined {
  if (!value || value.trim() !== value || /[\t\n\r]/.test(value)) return
  const slash = value.indexOf("/")
  if (slash <= 0) return
  const providerID = value.slice(0, slash)
  const rest = value.slice(slash + 1)
  const explicit = rest.indexOf("#")
  const split = explicit >= 0 ? explicit : known
    ? (known.has(catalogKey(providerID, rest)) ? -1 : rest.lastIndexOf(":"))
    : rest.indexOf(":")
  const id = split < 0 ? rest : rest.slice(0, split)
  const variant = split < 0 ? undefined : rest.slice(split + 1)
  const key = catalogKey(providerID, id)
  const tagged = id.includes("@") && !id.startsWith("@")
  if (!id || (variant === "" && explicit < 0) || (tagged && explicit < 0 && !known?.has(key))) return
  const effort = variant?.toLowerCase()
  const reference = !effort || variant === "auto" ? key : `${key}#${effort}`
  return { value, key, variant, reference }
}

export function modelOptions(
  current: readonly string[],
  fallback: readonly string[],
  catalog: readonly { providerID: string; id: string; name: string }[],
) {
  const usedRefs = new Set(current.map((entry) => parseModel(entry)?.reference))
  const options: { value: string; label: string }[] = []
  for (const { providerID, id, name } of catalog) {
    const key = catalogKey(providerID, id)
    if (usedRefs.has(key)) continue
    usedRefs.add(key)
    const model = `${providerID}/${id}`
    options.push({ value: /[:@]/.test(id) ? `${model}#` : model, label: name === id ? model : `${name} (${model})` })
  }
  for (const entry of fallback) {
    const model = parseModel(entry)
    if (!model || usedRefs.has(model.reference)) continue
    usedRefs.add(model.reference)
    options.push({ value: entry, label: `Restore ${entry}` })
  }
  return options
}

export function roleOrderAfterDrop(order: readonly string[], moved: string, target: string): string[] | undefined {
  const from = order.indexOf(moved)
  const to = order.indexOf(target)
  if (from < 0 || to < 0 || from === to) return
  const next = [...order]
  next.splice(from, 1)
  next.splice(to, 0, moved)
  return next
}

function parseModels(value: readonly string[], keys?: ReadonlySet<string>, retained: readonly string[] = []): ParsedModel[] {
  if (!Array.isArray(value) || value.length === 0) throw new RoleSettingsError("invalid_models", "A role needs at least one model")
  const seen = new Set<string>()
  return value.map((entry) => {
    const model = typeof entry === "string"
      ? parseModel(entry, retained.includes(entry) ? undefined : keys)
      : undefined
    if (!model) throw new RoleSettingsError("invalid_models", `Invalid model reference: ${String(entry)}`)
    if (seen.has(model.reference)) throw new RoleSettingsError("invalid_models", `Duplicate model: ${model.value}`)
    seen.add(model.reference)
    return model
  })
}

function validateModels(
  value: readonly string[],
  previous: readonly string[],
  configured: readonly string[],
  catalog: readonly RoleCatalogModel[],
  keys: ReadonlySet<string>,
): ParsedModel[] {
  const retained = [...previous, ...configured]
  const models = parseModels(value, keys, retained)
  const known = new Set(retained)
  for (const model of models) {
    if (known.has(model.value)) continue
    const available = catalog.find((entry) =>
      entry.enabled && entry.status === "active" && catalogKey(entry.providerID, entry.id) === model.key)
    if (!available) {
      throw new RoleSettingsError("unknown_model", `Unknown or unavailable model: ${model.key}`)
    }
    const { variant } = model
    if (variant && variant !== "auto" && !available.variants.some(({ id }) => {
      const label = id.toLowerCase()
      return label === variant.toLowerCase() || (variant === "off" && ["none", "no thinking"].includes(label))
    })) {
      throw new RoleSettingsError("unknown_model", `Unknown model variant: ${model.value}`)
    }
  }
  return models
}

function sameList(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

function parseOrder(value: unknown, configured: readonly string[]): string[] | undefined {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) return
  const order = value as string[]
  const expected = new Set(configured)
  if (order.length !== configured.length || new Set(order).size !== order.length) return
  if (order.some((name) => !expected.has(name))) return
  return order
}

function parseSaved(
  value: unknown,
  configured: ReadonlyMap<string, readonly string[]>,
  defaults: FallbackDefaults,
): SavedSettings {
  const result: SavedSettings = { models: Object.create(null) }
  if (!isRecord(value)) return result
  if (typeof value.fallbackEnabled === "boolean" && value.fallbackEnabled !== defaults.enabled) {
    result.fallbackEnabled = value.fallbackEnabled
  }
  if ((value.fallbackRevert === "cooldown-expiry" || value.fallbackRevert === "never") && value.fallbackRevert !== defaults.revert) {
    result.fallbackRevert = value.fallbackRevert
  }
  if (isRevertDelay(value.fallbackRevertDelayMs) && value.fallbackRevertDelayMs !== (defaults.revertDelayMs ?? defaultRevertDelayMs)) {
    result.fallbackRevertDelayMs = value.fallbackRevertDelayMs
  }
  const order = parseOrder(value.order, [...configured.keys()])
  if (order && !sameList(order, [...configured.keys()])) result.order = order
  if (!isRecord(value.models)) return result
  for (const [name, chain] of Object.entries(value.models)) {
    const configuredChain = configured.get(name)
    if (!configuredChain || !Array.isArray(chain) || chain.some((entry) => typeof entry !== "string")) continue
    try {
      const models = parseModels(chain as string[]).map(({ value }) => value)
      if (!sameList(models, configuredChain)) result.models[name] = models
    } catch {
      // Ignore a saved chain that no longer validates.
    }
  }
  return result
}

function hasOverrides(saved: SavedSettings): boolean {
  return saved.order !== undefined || saved.fallbackEnabled !== undefined || saved.fallbackRevert !== undefined
    || saved.fallbackRevertDelayMs !== undefined || Object.keys(saved.models).length > 0
}

// Locations load separate instances of the same plugin and share its settings.
let settingsQueue: Promise<unknown> = Promise.resolve()

export class RoleSettings {
  private constructor(
    private readonly configured: ReadonlyMap<string, readonly string[]>,
    private readonly storage: RoleSettingsStorage,
    private saved: SavedSettings,
    private readonly defaults: FallbackDefaults,
  ) {}

  static async load(
    configured: Record<string, readonly string[]>,
    storage: RoleSettingsStorage,
    defaults: FallbackDefaults = defaultFallback,
  ): Promise<RoleSettings> {
    const roles = new Map(Object.entries(configured).map(([name, chain]) => [name, [...chain]]))
    const saved = parseSaved(await storage.get(ROLE_SETTINGS_KEY), roles, defaults)
    return new RoleSettings(roles, storage, saved, defaults)
  }

  fallbackEnabled(): boolean {
    return this.saved.fallbackEnabled ?? this.defaults.enabled
  }

  fallbackRevert(): FallbackRevertPolicy {
    return this.saved.fallbackRevert ?? this.defaults.revert
  }

  fallbackRevertDelayMs(): number {
    return this.saved.fallbackRevertDelayMs ?? this.defaults.revertDelayMs ?? defaultRevertDelayMs
  }

  order(): string[] {
    const result: string[] = []
    const seen = new Set<string>()
    for (const name of this.saved.order ?? []) {
      if (this.configured.has(name) && !seen.has(name)) {
        result.push(name)
        seen.add(name)
      }
    }
    for (const name of this.configured.keys()) {
      if (!seen.has(name)) result.push(name)
    }
    return result
  }

  names(): string[] {
    return this.order()
  }

  has(name: string): boolean {
    return this.configured.has(name)
  }

  available(name: string): readonly string[] | undefined {
    return Object.hasOwn(this.saved.models, name) ? this.saved.models[name] : this.configured.get(name)
  }

  configuredChain(name: string): readonly string[] | undefined {
    return this.configured.get(name)
  }

  private editableModels(name: string): string[] {
    const seen = new Set<string>()
    return (this.available(name) ?? []).filter((entry) => {
      const reference = parseModel(entry)?.reference ?? entry
      if (seen.has(reference)) return false
      seen.add(reference)
      return true
    })
  }

  snapshot(): RoleSettingsSnapshot {
    return {
      defaults: !hasOverrides(this.saved),
      fallbackEnabled: this.fallbackEnabled(),
      fallbackRevert: this.fallbackRevert(),
      fallbackRevertDelayMs: this.fallbackRevertDelayMs(),
      roles: this.order().map((name) => ({
        name,
        models: this.editableModels(name),
        fallback: [...(this.configuredChain(name) ?? [])],
        overridden: Object.hasOwn(this.saved.models, name),
      })),
    }
  }

  async refresh(): Promise<void> {
    await this.locked(async () => {
      this.saved = await this.readSaved()
    })
  }

  async reorder(order: readonly string[]): Promise<void> {
    await this.locked(async () => {
      this.saved = await this.readSaved()
      const configuredOrder = [...this.configured.keys()]
      const parsed = parseOrder(order, configuredOrder)
      if (!parsed) throw new RoleSettingsError("invalid_order", "Role order must list every configured role exactly once")
      const next: SavedSettings = { ...this.saved, models: { ...this.saved.models } }
      if (sameList(parsed, configuredOrder)) {
        delete next.order
      } else {
        next.order = parsed
      }
      await this.persist(next)
    })
  }

  async setModels(
    name: string,
    models: readonly string[],
    catalog: readonly RoleCatalogModel[],
    expectedModels?: readonly string[],
  ): Promise<SetModelsResult> {
    return this.locked(async () => {
      this.saved = await this.readSaved()
      if (!this.configured.has(name)) throw new RoleSettingsError("unknown_role", `Unknown role: ${name}`)
      const previous = this.editableModels(name)
      if (expectedModels && !sameList(expectedModels, previous)) {
        throw new RoleSettingsError("stale_models", "Role models changed in another window. Review the refreshed list and try again.")
      }
      const configured = this.configured.get(name) ?? []
      const keys = new Set(catalog.map(({ providerID, id }) => catalogKey(providerID, id)))
      const parsed = validateModels(models, previous, configured, catalog, keys)
      // An explicit # separates catalog IDs with reserved characters from legacy selectors.
      const nextValues = parsed.map(({ value, key, variant }) =>
        !configured.includes(value) && /[:@]/.test(key) ? `${key}#${variant ?? ""}` : value)
      const nextKeys = new Set(parsed.map(({ reference }) => reference))
      const removed = previous.filter((entry) => {
        const reference = parseModel(entry)?.reference
        return reference !== undefined && !nextKeys.has(reference)
      })
      const next: SavedSettings = { ...this.saved, models: { ...this.saved.models, [name]: nextValues } }
      if (sameList(nextValues, configured)) {
        delete next.models[name]
      }
      await this.persist(next)
      return { removed }
    })
  }

  async setFallback(next: FallbackDefaults): Promise<void> {
    await this.locked(async () => {
      this.saved = await this.readSaved()
      const saved: SavedSettings = { ...this.saved, models: { ...this.saved.models } }
      if (next.enabled === this.defaults.enabled) delete saved.fallbackEnabled
      else saved.fallbackEnabled = next.enabled
      if (next.revert === this.defaults.revert) delete saved.fallbackRevert
      else saved.fallbackRevert = next.revert
      if (next.revertDelayMs === (this.defaults.revertDelayMs ?? defaultRevertDelayMs)) delete saved.fallbackRevertDelayMs
      else if (next.revertDelayMs !== undefined) saved.fallbackRevertDelayMs = next.revertDelayMs
      await this.persist(saved)
    })
  }

  async reset(): Promise<void> {
    await this.locked(async () => {
      await this.storage.remove(ROLE_SETTINGS_KEY)
      this.saved = { models: {} }
    })
  }

  private async readSaved(): Promise<SavedSettings> {
    return parseSaved(await this.storage.get(ROLE_SETTINGS_KEY), this.configured, this.defaults)
  }

  private async persist(next: SavedSettings): Promise<void> {
    if (hasOverrides(next)) {
      await this.storage.set(ROLE_SETTINGS_KEY, next)
    } else {
      await this.storage.remove(ROLE_SETTINGS_KEY)
    }
    this.saved = next
  }

  private async locked<T>(action: () => Promise<T>): Promise<T> {
    const run = settingsQueue.then(action, action)
    settingsQueue = run.then(() => undefined, () => undefined)
    return run
  }
}

/**
 * Roles feature boundary.
 *
 * The server runtime imports this module instead of reaching into the feature
 * implementation. The exported types and functions form the host-independent
 * domain surface that a future Rune host adapter can implement directly.
 */
export {
  ROLE_SETTINGS_KEY,
  RoleSettings,
  RoleSettingsError,
  catalogKey,
  defaultRevertDelayMs,
  isRevertDelay,
  modelOptions,
  parseModel,
  roleOrderAfterDrop,
  type FallbackDefaults,
  type FallbackRevertPolicy,
  type RoleCatalogModel,
  type RoleSetting,
  type RoleSettingsSnapshot,
  type RoleSettingsStorage,
} from "./role-settings.js"

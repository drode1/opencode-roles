const ModelRef = { type: "string" } as const

const Role = {
  type: "object",
  properties: {
    name: { type: "string" },
    models: { type: "array", items: ModelRef },
    fallback: { type: "array", items: ModelRef },
    overridden: { type: "boolean" },
  },
  required: ["name", "models", "fallback", "overridden"],
  additionalProperties: false,
} as const

const CatalogModel = {
  type: "object",
  properties: {
    providerID: { type: "string" },
    id: { type: "string" },
    name: { type: "string" },
  },
  required: ["providerID", "id", "name"],
  additionalProperties: false,
} as const

const Session = {
  type: "object",
  properties: {
    model: { type: "string" },
    role: { type: "string" },
  },
  additionalProperties: false,
} as const

const Snapshot = {
  type: "object",
  properties: {
    defaults: { type: "boolean" },
    roles: { type: "array", items: Role },
    catalog: { type: "array", items: CatalogModel },
    session: Session,
    notice: { type: "string" },
    conflict: { type: "boolean" },
    fallbackEnabled: { type: "boolean" },
    fallbackRevert: { type: "string", enum: ["cooldown-expiry", "never"] },
    fallbackRevertDelayMs: { type: "integer", minimum: 0 },
  },
  required: ["defaults", "roles", "catalog", "fallbackEnabled", "fallbackRevert", "fallbackRevertDelayMs"],
  additionalProperties: false,
} as const

const SessionInput = {
  type: "object",
  properties: { sessionID: { type: "string" } },
  additionalProperties: false,
} as const

const ErrorData = {
  type: "object",
  properties: { message: { type: "string" } },
  required: ["message"],
  additionalProperties: false,
} as const

const roleSettingsRpcDefinition = {
  id: "roles.settings",
  methods: {
    overview: {
      input: SessionInput,
      output: Snapshot,
    },
    reorder: {
      input: {
        type: "object",
        properties: {
          order: { type: "array", items: { type: "string" } },
          sessionID: { type: "string" },
        },
        required: ["order"],
        additionalProperties: false,
      },
      output: Snapshot,
      errors: {
        invalid_order: ErrorData,
      },
    },
    setModels: {
      input: {
        type: "object",
        properties: {
          role: { type: "string" },
          models: { type: "array", items: ModelRef },
          expectedModels: { type: "array", items: ModelRef },
          sessionID: { type: "string" },
        },
        required: ["role", "models"],
        additionalProperties: false,
      },
      output: Snapshot,
      errors: {
        unknown_role: ErrorData,
        invalid_models: ErrorData,
        unknown_model: ErrorData,
        stale_models: ErrorData,
      },
    },
    select: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          role: { type: "string" },
          model: { type: "string" },
        },
        required: ["sessionID", "role"],
        additionalProperties: false,
      },
      output: Snapshot,
      errors: {
        unknown_role: ErrorData,
        invalid_model: ErrorData,
        session_busy: ErrorData,
        no_model: ErrorData,
      },
    },
    reset: {
      input: SessionInput,
      output: Snapshot,
    },
    setFallback: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          enabled: { type: "boolean" },
          revert: { type: "string", enum: ["cooldown-expiry", "never"] },
          revertDelayMs: { type: "integer", minimum: 0 },
        },
        required: ["enabled", "revert"],
        additionalProperties: false,
      },
      output: Snapshot,
      errors: {
        invalid_fallback: ErrorData,
      },
    },
  },
  events: {
    selectionChanged: {
      schema: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        required: ["sessionID"],
        additionalProperties: false,
      },
    },
  },
} as const

export async function createRoleSettingsRpc() {
  const { Rpc } = await import("@opencode/plugin/rpc")
  return Rpc.define(roleSettingsRpcDefinition)
}

// @bun
// src/index.ts
import { readFile } from "fs/promises";

// src/codex-accounts.ts
var quotaErrors = new Set(["provider.quota", "provider.chatgpt-limit", "provider.chatgpt-workspace-limit"]);
var quotaCodes = new Set(["usage_limit_reached", "rate_limit_exceeded", "insufficient_quota"]);
var headers = ["authorization", "chatgpt-account-id"];
function codexEndpoint(value, protocol) {
  try {
    const url = new URL(value);
    return url.origin === `${protocol}//chatgpt.com` && !url.username && !url.password && url.pathname === "/backend-api/codex/responses";
  } catch {
    return false;
  }
}
function primary(event) {
  return event.kind === "primary" && event.model.providerID === "openai";
}
function accountID(value) {
  let id = value.metadata?.accountId ?? value.metadata?.accountID;
  try {
    const claims = JSON.parse(Buffer.from(value.access?.split(".")[1] ?? "", "base64url").toString());
    id = claims["https://api.openai.com/auth"]?.chatgpt_account_id ?? id;
  } catch {}
  return typeof id === "string" && /^[a-zA-Z0-9_-]+$/.test(id) ? id : undefined;
}
function sameModel(a, b) {
  return a.providerID === b.providerID && a.id === b.id && (a.variant ?? "default") === (b.variant ?? "default");
}
function blockKey(account, model) {
  return `${account}:${model.id.endsWith("-spark") ? "spark" : "chat"}`;
}
function unsupportedAccountModelMessage(message, model) {
  return typeof message === "string" && message.trim().replace(/\.$/, "") === `The '${model.id}' model is not supported when using Codex with a ChatGPT account`;
}
function unsupportedAccountModel(error, model) {
  return error?.code === "model_not_found" && unsupportedAccountModelMessage(error.message, model);
}
function websocketFailure(frame, model) {
  try {
    const event = JSON.parse(frame);
    if (event.type !== "error" && event.type !== "response.failed")
      return;
    const error = event.error ?? event.response?.error;
    if (event.status === 429 || event.status_code === 429 || quotaCodes.has(error?.code) || quotaCodes.has(error?.type))
      return "quota";
    if (unsupportedAccountModel(error, model))
      return "model";
  } catch {}
}
async function setupCodexAccounts(ctx, order) {
  const priority = [...new Set(order.map((label) => label.trim().toLowerCase()).filter(Boolean))];
  const blocks = new Map;
  const routes = new Map;
  const httpAttempts = new WeakMap;
  const options = { providerID: "openai" };
  async function choose(model, tried, start = 0) {
    const now = Date.now();
    for (const [key, until] of blocks)
      if (until <= now)
        blocks.delete(key);
    const integration = await ctx.integration.get({ integrationID: "openai" }).catch(() => {
      return;
    });
    const accounts = integration?.data.connections.filter((entry) => entry.type === "credential" && entry.method === "oauth" && entry.status?.status !== "needs_auth") ?? [];
    for (let position = start;position < priority.length; position++) {
      const label = priority[position];
      const exact = accounts.filter((entry) => entry.label.trim().toLowerCase() === label);
      const matches = exact.length ? exact : accounts.filter((entry) => entry.label.trim().toLowerCase().startsWith(`${label}@`));
      if (matches.length !== 1)
        continue;
      const account = matches[0];
      if (tried.has(account.id))
        continue;
      const key = blockKey(account.id, model);
      if (blocks.has(key))
        continue;
      const credential = await ctx.integration.connection.resolve(account).catch(() => {
        return;
      });
      if (credential?.type !== "oauth" || !credential.access || !credential.expires || credential.expires <= Date.now() || credential.methodID !== "chatgpt-browser" && credential.methodID !== "chatgpt-headless")
        continue;
      const id = accountID(credential);
      if (id && !blocks.has(key))
        return { connection: account.id, authorization: `Bearer ${credential.access}`, account: id, position, expires: credential.expires };
    }
  }
  async function assign(event, transport, apply) {
    const previous = routes.get(event.sessionID);
    const continuation = previous?.next && sameModel(previous.model, event.model) ? previous : undefined;
    const route = {
      model: { ...event.model },
      tried: continuation?.tried ?? new Set,
      overlapping: !!previous?.overlapping || !!previous && !continuation
    };
    routes.set(event.sessionID, route);
    let chosen = continuation?.next ?? await choose(route.model, route.tried);
    while (chosen) {
      const now = Date.now();
      const blockedUntil = blocks.get(blockKey(chosen.connection, route.model)) ?? 0;
      if (chosen.expires > now && blockedUntil <= now)
        break;
      chosen = await choose(route.model, route.tried, chosen.position + 1);
    }
    if (routes.get(event.sessionID) !== route)
      return;
    if (!chosen) {
      routes.delete(event.sessionID);
      if (continuation)
        throw new Error(`No eligible configured Codex accounts remain for ${route.model.id}`);
      return;
    }
    route.tried.add(chosen.connection);
    const attempt = { id: chosen.connection, position: chosen.position, transport };
    route.attempt = attempt;
    apply(chosen, attempt);
  }
  function currentAttempt(event, transport) {
    const route = routes.get(event.sessionID);
    if (route?.attempt?.transport === transport && sameModel(route.model, event.model))
      return route.attempt;
  }
  await ctx.session.hook("http.request", async (event) => {
    if (!primary(event))
      return;
    if (!codexEndpoint(event.request.url, "https:")) {
      routes.delete(event.sessionID);
      return;
    }
    await assign(event, "http", (chosen, attempt) => {
      event.request.headers.set(headers[0], chosen.authorization);
      event.request.headers.set(headers[1], chosen.account);
      httpAttempts.set(event.request, attempt);
    });
  }, options);
  await ctx.session.hook("http.response", async (event) => {
    if (!primary(event) || !codexEndpoint(event.request.url, "https:"))
      return;
    const attempt = httpAttempts.get(event.request);
    httpAttempts.delete(event.request);
    if (!attempt || attempt !== currentAttempt(event, "http"))
      return;
    const { status } = event.response;
    if (status === 429) {
      attempt.failure = "quota";
      return;
    }
    if (status < 400) {
      if (!routes.get(event.sessionID)?.overlapping)
        routes.delete(event.sessionID);
      return;
    }
    if (status >= 500)
      return;
    try {
      const body = await event.response.clone().json();
      if (attempt === currentAttempt(event, "http") && attempt.failure !== "quota" && unsupportedAccountModel(body?.error ?? body, event.model))
        attempt.failure = "model";
    } catch {}
  }, options);
  await ctx.session.hook("experimental.ws.handshake", async (event) => {
    if (!primary(event))
      return;
    if (!codexEndpoint(event.url, "wss:")) {
      routes.delete(event.sessionID);
      return;
    }
    await assign(event, "ws", (chosen) => {
      for (const name of Object.keys(event.headers)) {
        if (headers.some((header) => header === name.toLowerCase()))
          delete event.headers[name];
      }
      event.headers[headers[0]] = chosen.authorization;
      event.headers[headers[1]] = chosen.account;
    });
  }, options);
  await ctx.session.hook("experimental.ws.receive", (event) => {
    if (!primary(event))
      return;
    const attempt = currentAttempt(event, "ws");
    if (!attempt || attempt.failure === "quota")
      return;
    const failure = websocketFailure(event.frame, event.model);
    if (failure)
      attempt.failure = failure;
  }, options);
  await ctx.session.hook("retry", async (event) => {
    const route = routes.get(event.sessionID);
    const attempt = route?.attempt;
    if (!route || !attempt?.failure || !sameModel(route.model, event.model))
      return;
    if (attempt.failure === "model" && (route.overlapping || !unsupportedAccountModelMessage(event.error.message, event.model)))
      return;
    if (attempt.failure === "quota") {
      const quota = quotaErrors.has(event.error.type);
      if (!quota && event.error.type !== "provider.rate-limit" && event.error.status !== 429)
        return;
      const after = event.error.retryAfterMs;
      const duration = after && Number.isFinite(after) && after > 0 ? after : quota ? 30 * 60000 : 30000;
      const key = blockKey(attempt.id, event.model);
      blocks.set(key, Math.max(blocks.get(key) ?? 0, Date.now() + duration));
    }
    route.attempt = undefined;
    const next = await choose(route.model, route.tried, attempt.position + 1);
    if (routes.get(event.sessionID) !== route)
      return;
    if (next)
      route.next = next;
    else
      routes.delete(event.sessionID);
    event.decision = next ? { retry: true, delay: 0 } : { retry: false };
  }, options);
  return (sessionID) => {
    routes.delete(sessionID);
  };
}

// src/quota-reset.ts
var weekMs = 8 * 24 * 60 * 60 * 1000;
function positive(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}
function retryAfter(headers, now) {
  if (!headers || typeof headers !== "object")
    return;
  const value = Object.entries(headers).find(([name]) => name.toLowerCase() === "retry-after")?.[1];
  if (typeof value !== "string" && typeof value !== "number")
    return;
  const seconds = Number(value);
  if (Number.isFinite(seconds))
    return seconds > 0 ? Math.min(seconds * 1000, weekMs) : undefined;
  const date = Date.parse(String(value));
  if (Number.isNaN(date))
    return;
  return Math.min(Math.max(date - now, 0), weekMs);
}
function bodyDelay(body, now) {
  if (!body)
    return;
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    return;
  }
  if (!parsed || typeof parsed !== "object")
    return;
  const record = parsed;
  const error = record.error && typeof record.error === "object" ? record.error : record;
  const seconds = positive(error.resets_in_seconds);
  if (seconds)
    return Math.min(seconds * 1000, weekMs);
  const resetsAt = positive(error.resets_at);
  if (!resetsAt)
    return retryAfter(record.headers ?? error.headers, now);
  return Math.min(Math.max(resetsAt * 1000 - now, 0), weekMs);
}
function longerDelay(error, now = Date.now()) {
  const reset = bodyDelay(error.response?.body, now);
  return Math.max(positive(error.retryAfterMs) ?? 0, reset ?? 0, retryAfter(error.response?.headers, now) ?? 0) || undefined;
}

// src/role-settings.ts
var ROLE_SETTINGS_KEY = "role-settings";
var defaultRevertDelayMs = 5 * 60000;
function isRevertDelay(value) {
  return Number.isSafeInteger(value) && value >= 0;
}
var defaultFallback = { enabled: true, revert: "cooldown-expiry" };

class RoleSettingsError extends Error {
  code;
  constructor(code, message) {
    super(message);
    this.code = code;
    this.name = "RoleSettingsError";
  }
}
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function catalogKey(providerID, id) {
  return `${providerID === "openai-codex" ? "openai" : providerID}/${id}`;
}
function parseModel(value, known) {
  if (!value || value.trim() !== value || /[\t\n\r]/.test(value))
    return;
  const slash = value.indexOf("/");
  if (slash <= 0)
    return;
  const providerID = value.slice(0, slash);
  const rest = value.slice(slash + 1);
  const explicit = rest.indexOf("#");
  const split = explicit >= 0 ? explicit : known ? known.has(catalogKey(providerID, rest)) ? -1 : rest.lastIndexOf(":") : rest.indexOf(":");
  const id = split < 0 ? rest : rest.slice(0, split);
  const variant = split < 0 ? undefined : rest.slice(split + 1);
  const key = catalogKey(providerID, id);
  const tagged = id.includes("@") && !id.startsWith("@");
  if (!id || variant === "" && explicit < 0 || tagged && explicit < 0 && !known?.has(key))
    return;
  const effort = variant?.toLowerCase();
  const reference = !effort || variant === "auto" ? key : `${key}#${effort}`;
  return { value, key, variant, reference };
}
function parseModels(value, keys, retained = []) {
  if (!Array.isArray(value) || value.length === 0)
    throw new RoleSettingsError("invalid_models", "A role needs at least one model");
  const seen = new Set;
  return value.map((entry) => {
    const model = typeof entry === "string" ? parseModel(entry, retained.includes(entry) ? undefined : keys) : undefined;
    if (!model)
      throw new RoleSettingsError("invalid_models", `Invalid model reference: ${String(entry)}`);
    if (seen.has(model.reference))
      throw new RoleSettingsError("invalid_models", `Duplicate model: ${model.value}`);
    seen.add(model.reference);
    return model;
  });
}
function validateModels(value, previous, configured, catalog, keys) {
  const retained = [...previous, ...configured];
  const models = parseModels(value, keys, retained);
  const known = new Set(retained);
  for (const model of models) {
    if (known.has(model.value))
      continue;
    const available = catalog.find((entry) => entry.enabled && entry.status === "active" && catalogKey(entry.providerID, entry.id) === model.key);
    if (!available) {
      throw new RoleSettingsError("unknown_model", `Unknown or unavailable model: ${model.key}`);
    }
    const { variant } = model;
    if (variant && variant !== "auto" && !available.variants.some(({ id }) => {
      const label = id.toLowerCase();
      return label === variant.toLowerCase() || variant === "off" && ["none", "no thinking"].includes(label);
    })) {
      throw new RoleSettingsError("unknown_model", `Unknown model variant: ${model.value}`);
    }
  }
  return models;
}
function sameList(left, right) {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}
function parseOrder(value, configured) {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string"))
    return;
  const order = value;
  const expected = new Set(configured);
  if (order.length !== configured.length || new Set(order).size !== order.length)
    return;
  if (order.some((name) => !expected.has(name)))
    return;
  return order;
}
function parseSaved(value, configured, defaults) {
  const result = { models: Object.create(null) };
  if (!isRecord(value))
    return result;
  if (typeof value.fallbackEnabled === "boolean" && value.fallbackEnabled !== defaults.enabled) {
    result.fallbackEnabled = value.fallbackEnabled;
  }
  if ((value.fallbackRevert === "cooldown-expiry" || value.fallbackRevert === "never") && value.fallbackRevert !== defaults.revert) {
    result.fallbackRevert = value.fallbackRevert;
  }
  if (isRevertDelay(value.fallbackRevertDelayMs) && value.fallbackRevertDelayMs !== (defaults.revertDelayMs ?? defaultRevertDelayMs)) {
    result.fallbackRevertDelayMs = value.fallbackRevertDelayMs;
  }
  const order = parseOrder(value.order, [...configured.keys()]);
  if (order && !sameList(order, [...configured.keys()]))
    result.order = order;
  if (!isRecord(value.models))
    return result;
  for (const [name, chain] of Object.entries(value.models)) {
    const configuredChain = configured.get(name);
    if (!configuredChain || !Array.isArray(chain) || chain.some((entry) => typeof entry !== "string"))
      continue;
    try {
      const models = parseModels(chain).map(({ value }) => value);
      if (!sameList(models, configuredChain))
        result.models[name] = models;
    } catch {}
  }
  return result;
}
function hasOverrides(saved) {
  return saved.order !== undefined || saved.fallbackEnabled !== undefined || saved.fallbackRevert !== undefined || saved.fallbackRevertDelayMs !== undefined || Object.keys(saved.models).length > 0;
}
var settingsQueue = Promise.resolve();

class RoleSettings {
  configured;
  storage;
  saved;
  defaults;
  constructor(configured, storage, saved, defaults) {
    this.configured = configured;
    this.storage = storage;
    this.saved = saved;
    this.defaults = defaults;
  }
  static async load(configured, storage, defaults = defaultFallback) {
    const roles = new Map(Object.entries(configured).map(([name, chain]) => [name, [...chain]]));
    const saved = parseSaved(await storage.get(ROLE_SETTINGS_KEY), roles, defaults);
    return new RoleSettings(roles, storage, saved, defaults);
  }
  fallbackEnabled() {
    return this.saved.fallbackEnabled ?? this.defaults.enabled;
  }
  fallbackRevert() {
    return this.saved.fallbackRevert ?? this.defaults.revert;
  }
  fallbackRevertDelayMs() {
    return this.saved.fallbackRevertDelayMs ?? this.defaults.revertDelayMs ?? defaultRevertDelayMs;
  }
  order() {
    const result = [];
    const seen = new Set;
    for (const name of this.saved.order ?? []) {
      if (this.configured.has(name) && !seen.has(name)) {
        result.push(name);
        seen.add(name);
      }
    }
    for (const name of this.configured.keys()) {
      if (!seen.has(name))
        result.push(name);
    }
    return result;
  }
  names() {
    return this.order();
  }
  has(name) {
    return this.configured.has(name);
  }
  available(name) {
    return Object.hasOwn(this.saved.models, name) ? this.saved.models[name] : this.configured.get(name);
  }
  configuredChain(name) {
    return this.configured.get(name);
  }
  editableModels(name) {
    const seen = new Set;
    return (this.available(name) ?? []).filter((entry) => {
      const reference = parseModel(entry)?.reference ?? entry;
      if (seen.has(reference))
        return false;
      seen.add(reference);
      return true;
    });
  }
  snapshot() {
    return {
      defaults: !hasOverrides(this.saved),
      fallbackEnabled: this.fallbackEnabled(),
      fallbackRevert: this.fallbackRevert(),
      fallbackRevertDelayMs: this.fallbackRevertDelayMs(),
      roles: this.order().map((name) => ({
        name,
        models: this.editableModels(name),
        fallback: [...this.configuredChain(name) ?? []],
        overridden: Object.hasOwn(this.saved.models, name)
      }))
    };
  }
  async refresh() {
    await this.locked(async () => {
      this.saved = await this.readSaved();
    });
  }
  async reorder(order) {
    await this.locked(async () => {
      this.saved = await this.readSaved();
      const configuredOrder = [...this.configured.keys()];
      const parsed = parseOrder(order, configuredOrder);
      if (!parsed)
        throw new RoleSettingsError("invalid_order", "Role order must list every configured role exactly once");
      const next = { ...this.saved, models: { ...this.saved.models } };
      if (sameList(parsed, configuredOrder)) {
        delete next.order;
      } else {
        next.order = parsed;
      }
      await this.persist(next);
    });
  }
  async setModels(name, models, catalog, expectedModels) {
    return this.locked(async () => {
      this.saved = await this.readSaved();
      if (!this.configured.has(name))
        throw new RoleSettingsError("unknown_role", `Unknown role: ${name}`);
      const previous = this.editableModels(name);
      if (expectedModels && !sameList(expectedModels, previous)) {
        throw new RoleSettingsError("stale_models", "Role models changed in another window. Review the refreshed list and try again.");
      }
      const configured = this.configured.get(name) ?? [];
      const keys = new Set(catalog.map(({ providerID, id }) => catalogKey(providerID, id)));
      const parsed = validateModels(models, previous, configured, catalog, keys);
      const nextValues = parsed.map(({ value, key, variant }) => !configured.includes(value) && /[:@]/.test(key) ? `${key}#${variant ?? ""}` : value);
      const nextKeys = new Set(parsed.map(({ reference }) => reference));
      const removed = previous.filter((entry) => {
        const reference = parseModel(entry)?.reference;
        return reference !== undefined && !nextKeys.has(reference);
      });
      const next = { ...this.saved, models: { ...this.saved.models, [name]: nextValues } };
      if (sameList(nextValues, configured)) {
        delete next.models[name];
      }
      await this.persist(next);
      return { removed };
    });
  }
  async setFallback(next) {
    await this.locked(async () => {
      this.saved = await this.readSaved();
      const saved = { ...this.saved, models: { ...this.saved.models } };
      if (next.enabled === this.defaults.enabled)
        delete saved.fallbackEnabled;
      else
        saved.fallbackEnabled = next.enabled;
      if (next.revert === this.defaults.revert)
        delete saved.fallbackRevert;
      else
        saved.fallbackRevert = next.revert;
      if (next.revertDelayMs === (this.defaults.revertDelayMs ?? defaultRevertDelayMs))
        delete saved.fallbackRevertDelayMs;
      else if (next.revertDelayMs !== undefined)
        saved.fallbackRevertDelayMs = next.revertDelayMs;
      await this.persist(saved);
    });
  }
  async reset() {
    await this.locked(async () => {
      await this.storage.remove(ROLE_SETTINGS_KEY);
      this.saved = { models: {} };
    });
  }
  async readSaved() {
    return parseSaved(await this.storage.get(ROLE_SETTINGS_KEY), this.configured, this.defaults);
  }
  async persist(next) {
    if (hasOverrides(next)) {
      await this.storage.set(ROLE_SETTINGS_KEY, next);
    } else {
      await this.storage.remove(ROLE_SETTINGS_KEY);
    }
    this.saved = next;
  }
  async locked(action) {
    const run = settingsQueue.then(action, action);
    settingsQueue = run.then(() => {
      return;
    }, () => {
      return;
    });
    return run;
  }
}

// src/rpc.ts
var ModelRef = { type: "string" };
var Role = {
  type: "object",
  properties: {
    name: { type: "string" },
    models: { type: "array", items: ModelRef },
    fallback: { type: "array", items: ModelRef },
    overridden: { type: "boolean" }
  },
  required: ["name", "models", "fallback", "overridden"],
  additionalProperties: false
};
var CatalogModel = {
  type: "object",
  properties: {
    providerID: { type: "string" },
    id: { type: "string" },
    name: { type: "string" }
  },
  required: ["providerID", "id", "name"],
  additionalProperties: false
};
var Session = {
  type: "object",
  properties: {
    model: { type: "string" },
    role: { type: "string" }
  },
  additionalProperties: false
};
var Snapshot = {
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
    fallbackRevertDelayMs: { type: "integer", minimum: 0 }
  },
  required: ["defaults", "roles", "catalog", "fallbackEnabled", "fallbackRevert", "fallbackRevertDelayMs"],
  additionalProperties: false
};
var SessionInput = {
  type: "object",
  properties: { sessionID: { type: "string" } },
  additionalProperties: false
};
var ErrorData = {
  type: "object",
  properties: { message: { type: "string" } },
  required: ["message"],
  additionalProperties: false
};
var roleSettingsRpcDefinition = {
  id: "roles.settings",
  methods: {
    overview: {
      input: SessionInput,
      output: Snapshot
    },
    reorder: {
      input: {
        type: "object",
        properties: {
          order: { type: "array", items: { type: "string" } },
          sessionID: { type: "string" }
        },
        required: ["order"],
        additionalProperties: false
      },
      output: Snapshot,
      errors: {
        invalid_order: ErrorData
      }
    },
    setModels: {
      input: {
        type: "object",
        properties: {
          role: { type: "string" },
          models: { type: "array", items: ModelRef },
          expectedModels: { type: "array", items: ModelRef },
          sessionID: { type: "string" }
        },
        required: ["role", "models"],
        additionalProperties: false
      },
      output: Snapshot,
      errors: {
        unknown_role: ErrorData,
        invalid_models: ErrorData,
        unknown_model: ErrorData,
        stale_models: ErrorData
      }
    },
    select: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          role: { type: "string" },
          model: { type: "string" }
        },
        required: ["sessionID", "role"],
        additionalProperties: false
      },
      output: Snapshot,
      errors: {
        unknown_role: ErrorData,
        invalid_model: ErrorData,
        session_busy: ErrorData,
        no_model: ErrorData
      }
    },
    reset: {
      input: SessionInput,
      output: Snapshot
    },
    setFallback: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          enabled: { type: "boolean" },
          revert: { type: "string", enum: ["cooldown-expiry", "never"] },
          revertDelayMs: { type: "integer", minimum: 0 }
        },
        required: ["enabled", "revert"],
        additionalProperties: false
      },
      output: Snapshot,
      errors: {
        invalid_fallback: ErrorData
      }
    }
  },
  events: {
    selectionChanged: {
      schema: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        required: ["sessionID"],
        additionalProperties: false
      }
    }
  }
};
async function createRoleSettingsRpc() {
  const { Rpc } = await import("@opencode/plugin/rpc");
  return Rpc.define(roleSettingsRpcDefinition);
}

// src/index.ts
class SelectionError extends Error {
  code;
  constructor(code, message) {
    super(message);
    this.code = code;
    this.name = "SelectionError";
  }
}
var eventTypes = [
  "session.step.started",
  "session.execution.failed",
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.interrupted",
  "session.deleted",
  "session.moved"
];
function modelRef(model) {
  const variant = model.variant && model.variant !== "default" ? `#${model.variant}` : "";
  return `${model.providerID}/${model.id}${variant}`;
}
function cooldownMs({ error, retryAfterMs }) {
  if (retryAfterMs && retryAfterMs > 0)
    return retryAfterMs;
  switch (error) {
    case "provider.rate-limit":
      return 30000;
    case "provider.internal":
      return 20000;
    case "provider.quota":
    case "provider.free-limit":
    case "provider.go-limit":
    case "provider.chatgpt-limit":
    case "provider.chatgpt-workspace-limit":
    case "provider.model-budget-limit":
      return 30 * 60000;
    default:
      return 5 * 60000;
  }
}
var rateLimitErrorTypes = new Set([
  "provider.rate-limit",
  "provider.quota",
  "provider.free-limit",
  "provider.go-limit",
  "provider.chatgpt-limit",
  "provider.chatgpt-workspace-limit",
  "provider.model-budget-limit"
]);
function fallbackError(error, retry) {
  const { type, status, message, response } = error;
  const text = [type, message, response?.body].join(`
`);
  if (status && status >= 400 && status < 500 && status !== 429 && status !== 408)
    return;
  const permanent = /provider\.(auth|budget-limit|content-filter|unsupported-operation)|permission\.rejected|denied|not[-_ ]found|invalid[-_ ](request|api[-_ ]key)|authentication|unauthorized|forbidden|"status(?:_?code)?"\s*:\s*(400|401|403|404|422)\b/i;
  if (permanent.test(text))
    return;
  if (rateLimitErrorTypes.has(type))
    return type;
  if (/insufficient[_ -]quota|quota[_ -](exceeded|exhausted)|usage[_ -]limit|out of usage/i.test(text))
    return "provider.quota";
  if (status === 429 || /"status(?:_?code)?"\s*:\s*429\b|rate[-_ ]?limit|too many requests|resource[_ -]exhausted|capacity_limit/i.test(text)) {
    return "provider.rate-limit";
  }
  if (!retry && ["provider.transport", "provider.internal", "provider.timeout", "provider.no-route"].includes(type))
    return type;
}
function namesModel(message, { providerID, id }) {
  const name = `${providerID}/${id}`;
  const at = message?.indexOf(name) ?? -1;
  return at >= 0 && /^(?:$|:\s|\.?\s|\.$)/.test(message.slice(at + name.length));
}
function accountRotators() {
  const shared = globalThis[Symbol.for("eremezov.opencode.account-rotation")];
  return shared instanceof Set ? shared : [];
}
function idle(session) {
  return session.time.busy === undefined || Number(session.time.busy) <= Number(session.time.idle);
}
function roleDirective(text, hasRole) {
  if (text.startsWith("\\@")) {
    const escaped = /^\\@([A-Za-z0-9-]+)/.exec(text);
    return escaped && hasRole(escaped[1]) ? { text: text.slice(1) } : undefined;
  }
  const match = /^@([A-Za-z0-9-]+)(?=\s|$)/.exec(text);
  if (!match || !hasRole(match[1]))
    return;
  return { role: match[1], task: text.slice(match[0].length).replace(/^(?:[ \t]|\r?\n)/, "") };
}
function sessionModelReference(model) {
  if (!model)
    return;
  return parseModel(model.includes("#") ? model : `${model}#`)?.reference;
}
var modelKey = (model) => catalogKey(model.providerID, model.id);
var chainIndex = (chain, model) => chain.findIndex((entry) => parseModel(entry)?.key === modelKey(model));
var startsWith = (chain, model) => model !== undefined && sessionModelReference(model)?.toLowerCase() === parseModel(chain[0] ?? "")?.reference.toLowerCase();
var catalogSettlesMs = 1e4;
var catalogWaitMs = 3000;
var recentMs = 7 * 24 * 60 * 60000;
var chainText = (chain) => chain.join(`
`);
async function loadSelector() {
  const bytes = await readFile(new URL("./roles.wasm", import.meta.url));
  const { instance } = await WebAssembly.instantiate(bytes);
  const engine = instance.exports;
  const encoder = new TextEncoder;
  const decoder = new TextDecoder;
  return async function select(ctx, chain, args) {
    const { data } = await ctx.model.list();
    const catalog = data.filter((model) => model.enabled && model.status === "active").map((model) => [model.providerID, model.id, ...model.variants.map(({ id }) => id)].join("\t"));
    const input = encoder.encode(`${args.join(`
`)}

${chain.join(`
`)}

${catalog.join(`
`)}`);
    const offset = engine.reserve(input.length);
    new Uint8Array(engine.memory.buffer, offset, input.length).set(input);
    const size = engine.run();
    if (size < 0)
      throw new Error("opencode-roles: invalid model selection input");
    if (!size)
      return;
    const value = decoder.decode(new Uint8Array(engine.memory.buffer, engine.output(), size));
    const [selector, variant] = value.split("#", 2);
    const slash = selector.indexOf("/");
    return { providerID: selector.slice(0, slash), id: selector.slice(slash + 1), ...variant ? { variant } : {} };
  };
}
var src_default = {
  id: "roles",
  async setup(ctx) {
    const startedAt = Date.now();
    const configuredRoles = ctx.options.roles ?? {};
    if (!Object.keys(configuredRoles).length)
      throw new Error("opencode-roles: configure at least one role");
    const revertDelayMs = ctx.options.fallbackRevertDelayMs;
    if (revertDelayMs !== undefined && !isRevertDelay(revertDelayMs)) {
      throw new Error("opencode-roles: fallbackRevertDelayMs must be a non-negative integer");
    }
    const roleSettings = await RoleSettings.load(configuredRoles, ctx.storage, {
      enabled: ctx.options.fallback !== false,
      revert: ctx.options.fallbackRevertPolicy === "never" ? "never" : "cooldown-expiry",
      revertDelayMs
    });
    const agentRoles = new Map(Object.entries(ctx.options.agentRoles ?? {}));
    for (const [agent, role] of agentRoles) {
      if (!roleSettings.has(role))
        throw new Error(`opencode-roles: unknown role @${role} for agent ${agent}`);
    }
    const select = await loadSelector();
    const active = new Map;
    const pending = new Map;
    const locks = new Map;
    const controller = new AbortController;
    const accountOrder = ctx.options.codexAccountOrder;
    const forgetAccount = accountOrder?.length ? await setupCodexAccounts(ctx, accountOrder) : undefined;
    function locked(sessionID, task) {
      const previous = locks.get(sessionID) ?? Promise.resolve();
      const next = previous.catch(() => {}).then(task);
      locks.set(sessionID, next);
      next.finally(() => {
        if (locks.get(sessionID) === next)
          locks.delete(sessionID);
      }).catch(() => {});
      return next;
    }
    async function apply(sessionID, model, state, keepOneShot = false) {
      const existing = await ctx.storage.get(sessionID);
      await ctx.session.switchModel({ sessionID, model });
      await ctx.storage.set(sessionID, {
        ...state,
        ...keepOneShot && existing?.oneShot ? { oneShot: existing.oneShot } : {},
        model: modelRef(model)
      });
      await roleRpc.events.emit("selectionChanged", { sessionID });
    }
    async function restoreLocked(sessionID) {
      const bound = await ctx.storage.get(sessionID);
      const shot = bound?.oneShot;
      if (!bound || !shot)
        return;
      const session = await ctx.session.get({ sessionID });
      if (!idle(session))
        return;
      if (!session.model || modelRef(session.model) !== modelRef(shot.previousModel)) {
        await ctx.session.switchModel({ sessionID, model: shot.previousModel });
      }
      if (shot.previous)
        await ctx.storage.set(sessionID, shot.previous);
      else
        await ctx.storage.remove(sessionID);
      await roleRpc.events.emit("selectionChanged", { sessionID });
    }
    async function chooseRole(sessionID, role, requested) {
      await roleSettings.refresh();
      if (!roleSettings.has(role))
        throw new Error("Unknown role: " + role);
      let chain = roleSettings.available(role);
      if (!chain?.length)
        throw new Error("No available model for @" + role);
      const mode = chain === roleSettings.configuredChain(role) ? "first" : "first-catalog";
      if (requested) {
        if (!chain.includes(requested))
          throw new Error(requested + " is not available for @" + role);
        chain = [requested];
      }
      const model = await select(ctx, chain, [mode]);
      if (!model)
        throw new Error("No available model for @" + role);
      return model;
    }
    async function selectLoaded(chain, [mode, ...blocked]) {
      const deadline = Math.min(Date.now() + catalogWaitMs, startedAt + catalogSettlesMs);
      const wanted = chain.findIndex((entry) => !blocked.includes(parseModel(entry)?.key ?? ""));
      while (true) {
        const model = await select(ctx, chain, [mode, ...blocked]);
        if (model && chainIndex(chain, model) === wanted || Date.now() >= deadline)
          return model;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    function chosen(role, model) {
      const chain = roleSettings.configuredChain(role);
      return chain && startsWith(chain, model) ? { chain: chainText(chain) } : { manual: true };
    }
    async function followLocked(sessionID) {
      const bound = await ctx.storage.get(sessionID);
      if (!bound || bound.role === "off" || bound.manual || bound.oneShot)
        return false;
      const chain = roleSettings.configuredChain(bound.role);
      if (!chain || roleSettings.available(bound.role) !== chain)
        return false;
      const text = chainText(chain);
      if (bound.chain === text)
        return false;
      const session = await ctx.session.get({ sessionID });
      if (session.location && session.location.directory !== ctx.location.directory)
        return false;
      if (bound.chain === undefined) {
        if (!startsWith(chain, bound.primary ? modelRef(bound.primary) : bound.model))
          return false;
        await ctx.storage.set(sessionID, { ...bound, chain: text });
        return false;
      }
      if (!idle(session) || !session.model || modelRef(session.model) !== bound.model)
        return false;
      if (bound.agent !== undefined && (bound.agent !== session.agent || agentRoles.get(bound.agent) !== bound.role))
        return false;
      const now = Date.now();
      const cooldowns = Object.fromEntries(Object.entries(bound.cooldowns ?? {}).filter(([, until]) => until > now));
      const next = await selectLoaded(chain, ["first", ...Object.keys(cooldowns)]);
      if (!next)
        return false;
      const [latest, latestBound] = await Promise.all([ctx.session.get({ sessionID }), ctx.storage.get(sessionID)]);
      if (!idle(latest) || !latest.model || modelRef(latest.model) !== bound.model || JSON.stringify(latestBound) !== JSON.stringify(bound))
        return false;
      const state = {
        role: bound.role,
        ...bound.agent !== undefined ? { agent: bound.agent } : {},
        chain: text,
        ...chainIndex(chain, next) > 0 ? { spareSince: now } : {},
        cooldowns
      };
      if (modelRef(next) === bound.model)
        await ctx.storage.set(sessionID, { ...state, model: bound.model });
      else
        await apply(sessionID, next, state);
      return true;
    }
    async function followFleet() {
      let after;
      do {
        const page = await ctx.storage.scan({ prefix: "ses_", ...after ? { after } : {} });
        for (const { key, value } of page.entries) {
          if (controller.signal.aborted)
            return;
          const bound = value;
          const chain = bound?.role ? roleSettings.configuredChain(bound.role) : undefined;
          if (!bound || !chain || bound.manual || bound.chain === chainText(chain))
            continue;
          try {
            const session = await ctx.session.get({ sessionID: key });
            if (!session.metadata?.fleet || session.location?.directory !== ctx.location.directory || Number(session.time.idle ?? 0) < Date.now() - recentMs)
              continue;
            await locked(key, () => followLocked(key));
          } catch {}
        }
        after = page.next;
      } while (after);
    }
    async function selectRole(sessionID, role, requested) {
      await roleSettings.refresh();
      if (!roleSettings.has(role))
        throw new SelectionError("unknown_role", `Unknown role: ${role}`);
      if (!idle(await ctx.session.get({ sessionID }))) {
        throw new SelectionError("session_busy", "Wait for the current turn before changing role");
      }
      let chain = roleSettings.available(role);
      if (!chain?.length)
        throw new SelectionError("no_model", `No available model for @${role}`);
      const mode = chain === roleSettings.configuredChain(role) ? "first" : "first-catalog";
      if (requested) {
        if (!chain.includes(requested))
          throw new SelectionError("invalid_model", `${requested} is not available for @${role}`);
        chain = [requested];
      }
      const model = await selectLoaded(chain, [mode]);
      if (!model)
        throw new SelectionError("no_model", `No available model for @${role}`);
      if (!idle(await ctx.session.get({ sessionID }))) {
        throw new SelectionError("session_busy", "Wait for the current turn before changing role");
      }
      pending.delete(sessionID);
      await apply(sessionID, model, {
        role,
        ...requested ? { manual: true } : mode === "first" ? { chain: chainText(chain) } : {},
        ...chainIndex(chain, model) > 0 ? { spareSince: Date.now() } : {}
      });
      return model;
    }
    async function sessionInfo(sessionID) {
      if (!sessionID)
        return;
      try {
        const [session, bound] = await Promise.all([
          ctx.session.get({ sessionID }),
          ctx.storage.get(sessionID)
        ]);
        const model = session.model ? modelRef(session.model) : undefined;
        return {
          ...model ? { model } : {},
          ...model && bound?.role && bound.model === model ? { role: bound.role } : {}
        };
      } catch {
        return;
      }
    }
    async function catalog() {
      const { data } = await ctx.model.list();
      return data.map((model) => ({
        providerID: model.providerID,
        id: model.id,
        name: model.name ?? model.id,
        enabled: model.enabled,
        status: model.status,
        variants: model.variants
      })).sort((left, right) => left.providerID.localeCompare(right.providerID) || left.id.localeCompare(right.id));
    }
    async function snapshot(sessionID, saved, info) {
      const [roles, models, session] = await Promise.all([
        Promise.resolve(roleSettings.snapshot()),
        catalog(),
        info ? Promise.resolve(info) : sessionInfo(sessionID)
      ]);
      return {
        ...roles,
        catalog: models.filter((model) => model.enabled && model.status === "active").map(({ providerID, id, name }) => ({ providerID, id, name })),
        ...session ? { session } : {},
        ...saved ? { notice: saved.notice } : {},
        ...saved?.conflict ? { conflict: true } : {}
      };
    }
    function savedNotice(action, info, role, fallback = [], removed = []) {
      const current = info?.model ? ` The current session model ${info.model} was not changed.` : " The current session model was not changed.";
      if (action === "reset")
        return { notice: `Reset to configured role defaults. Configured fallback was not changed.${current}` };
      if (action === "order")
        return { notice: `Saved role order. Configured fallback was not changed.${current}` };
      const fallbackRefs = new Set(fallback.map((entry) => parseModel(entry)?.reference));
      const removedFromFallback = removed.filter((entry) => fallbackRefs.has(parseModel(entry)?.reference));
      const currentRef = sessionModelReference(info?.model);
      const currentRemoved = currentRef && removed.some((entry) => parseModel(entry)?.reference === currentRef);
      if (removedFromFallback.length || currentRemoved) {
        const details = removedFromFallback.length ? `Removed from explicit selection: ${removedFromFallback.join(", ")}. It remains in the configured fallback.` : `The current session model ${info?.model} is no longer in the explicit selection.`;
        return {
          conflict: true,
          notice: `Saved @${role} availability. ${details}${current}`
        };
      }
      return { notice: `Saved @${role} availability. Configured fallback was not changed.${current}` };
    }
    const roleRpc = await ctx.rpc.register(await createRoleSettingsRpc(), {
      overview: async (input) => {
        await roleSettings.refresh();
        return snapshot(input.sessionID);
      },
      reorder: async (input, context) => {
        const value = input;
        if (!Array.isArray(value.order))
          return context.error("invalid_order", "Role order must be an array", { message: "Role order must be an array" });
        try {
          await roleSettings.reorder(value.order);
        } catch (error) {
          if (error instanceof RoleSettingsError)
            return context.error(error.code, error.message, { message: error.message });
          throw error;
        }
        const info = await sessionInfo(value.sessionID);
        return snapshot(value.sessionID, savedNotice("order", info), info);
      },
      setModels: async (input, context) => {
        const value = input;
        if (typeof value.role !== "string" || !Array.isArray(value.models)) {
          return context.error("invalid_models", "Role and models are required", { message: "Role and models are required" });
        }
        const models = await catalog();
        let result;
        try {
          result = await roleSettings.setModels(value.role, value.models, models, value.expectedModels);
        } catch (error) {
          if (error instanceof RoleSettingsError)
            return context.error(error.code, error.message, { message: error.message });
          throw error;
        }
        const info = await sessionInfo(value.sessionID);
        const fallback = roleSettings.configuredChain(value.role) ?? [];
        return snapshot(value.sessionID, savedNotice("models", info, value.role, fallback, result.removed), info);
      },
      select: async (input, context) => {
        const value = input;
        if (typeof value.sessionID !== "string" || typeof value.role !== "string") {
          return context.error("unknown_role", "Session and role are required", { message: "Session and role are required" });
        }
        let model;
        try {
          model = await selectRole(value.sessionID, value.role, value.model);
        } catch (error) {
          if (error instanceof SelectionError)
            return context.error(error.code, error.message, { message: error.message });
          throw error;
        }
        const info = await sessionInfo(value.sessionID);
        const selected = modelRef(model);
        const chain = roleSettings.configuredChain(value.role) ?? [];
        const outsideFallback = roleSettings.fallbackEnabled() && !chain.some((entry) => parseModel(entry)?.key === catalogKey(model.providerID, model.id));
        const notice = `Selected @${value.role}: ${selected}.`;
        return snapshot(value.sessionID, outsideFallback ? { notice: `${notice} Configured fallback cannot continue from this model.`, conflict: true } : { notice }, info);
      },
      reset: async (input) => {
        const value = input;
        await roleSettings.refresh();
        const info = await sessionInfo(value.sessionID);
        const currentRef = sessionModelReference(info?.model);
        const affected = currentRef && roleSettings.snapshot().roles.filter(({ name, models, fallback }) => (!info?.role || info.role === name) && models.some((entry) => parseModel(entry)?.reference === currentRef) && !fallback.some((entry) => parseModel(entry)?.reference === currentRef));
        await roleSettings.reset();
        if (affected && affected.length) {
          const roles = affected.map(({ name }) => `@${name}`).join(", ");
          return snapshot(value.sessionID, {
            notice: `Reset to configured role defaults. The current model ${info?.model} is no longer in explicit selection for ${roles}. The session model was not changed.`,
            conflict: true
          }, info);
        }
        return snapshot(value.sessionID, savedNotice("reset", info), info);
      },
      setFallback: async (input, context) => {
        const value = input;
        if (typeof value.enabled !== "boolean" || value.revert !== "cooldown-expiry" && value.revert !== "never" || value.revertDelayMs !== undefined && !isRevertDelay(value.revertDelayMs)) {
          return context.error("invalid_fallback", "Fallback settings are invalid", { message: "Fallback settings are invalid" });
        }
        await roleSettings.setFallback({ enabled: value.enabled, revert: value.revert, revertDelayMs: value.revertDelayMs });
        const info = await sessionInfo(value.sessionID);
        return snapshot(value.sessionID, {
          notice: "Saved fallback settings. The current session model was not changed."
        }, info);
      }
    });
    await ctx.command.transform((editor) => editor.add({
      name: "role",
      description: `Select model role for this session: ${roleSettings.names().join(", ")}; off disables fallback`,
      async execute({ sessionID, prompt }) {
        const role = (prompt.text ?? "").trim().replace(/^@/, "");
        if (role === "off") {
          pending.delete(sessionID);
          await ctx.storage.set(sessionID, { role });
          await roleRpc.events.emit("selectionChanged", { sessionID });
          return;
        }
        try {
          await selectRole(sessionID, role);
        } catch (error) {
          if (error instanceof SelectionError && error.code === "unknown_role") {
            throw new Error(`Usage: /role <${[...roleSettings.names(), "off"].join(" | ")}>`);
          }
          if (error instanceof SelectionError)
            throw new Error(error.message);
          throw error;
        }
      }
    }));
    async function promptHook(event) {
      const sessionID = event.sessionID;
      const directive = roleDirective(event.prompt?.text ?? "", (name) => roleSettings.has(name));
      const existing = await ctx.storage.get(sessionID);
      if (existing?.oneShot) {
        const session = await ctx.session.get({ sessionID });
        if (idle(session))
          await restoreLocked(sessionID);
      }
      if (directive && "role" in directive) {
        const task = directive.task;
        if (!task.trim()) {
          throw new Error("Missing task after @" + directive.role + ". Use /role " + directive.role + " to switch persistently.");
        }
        const model = await chooseRole(sessionID, directive.role);
        if (!model)
          throw new Error("No available model for @" + directive.role);
        const current = await ctx.session.get({ sessionID });
        const agentID = current.agent ?? "build";
        const previousModel = current.model ?? (await ctx.agent.get({ agentID })).data.model;
        if (!previousModel)
          throw new Error("Cannot read the current model for @" + directive.role);
        const previous = await ctx.storage.get(sessionID);
        const marker = {
          previous: previous ?? null,
          previousModel: { ...previousModel },
          role: directive.role
        };
        await ctx.storage.set(sessionID, { role: directive.role, model: modelRef(model), oneShot: marker });
        try {
          await ctx.session.switchModel({ sessionID, model });
        } catch (error) {
          if (marker.previous)
            await ctx.storage.set(sessionID, marker.previous);
          else
            await ctx.storage.remove(sessionID);
          throw error;
        }
        event.prompt.text = task;
        pending.delete(sessionID);
        return;
      }
      if (directive && "text" in directive)
        event.prompt.text = directive.text;
      const selected = event.metadata?.model;
      if (selected?.providerID && selected.modelID) {
        const session = await ctx.session.get({ sessionID });
        const current = session.model;
        if (!session.parentID && current && current.providerID === selected.providerID && current.id === selected.modelID && (!selected.variant || (current.variant ?? "default") === selected.variant)) {
          const bound = await ctx.storage.get(sessionID);
          pending.delete(sessionID);
          if (bound?.role === "off")
            return;
          const automaticRole = session.agent ? agentRoles.get(session.agent) : undefined;
          const stale = bound?.agent !== undefined && (bound.agent !== session.agent || bound.role !== automaticRole);
          const previous = stale ? undefined : bound;
          const role = previous?.role ?? automaticRole ?? (roleSettings.has("default") ? "default" : undefined);
          if (role) {
            const roleAgent = previous?.agent ?? (automaticRole === role ? session.agent : undefined);
            const model = modelRef(current);
            const changed = !previous || previous.role !== role || previous.model !== model || previous.agent !== roleAgent || previous.primary !== undefined || previous.fallbackAt !== undefined || previous.spareSince !== undefined || previous.oneShot !== undefined;
            if (changed) {
              await ctx.storage.set(sessionID, {
                role,
                ...roleAgent !== undefined ? { agent: roleAgent } : {},
                ...previous?.cooldowns ? { cooldowns: previous.cooldowns } : {},
                ...chosen(role, model),
                model
              });
              await roleRpc.events.emit("selectionChanged", { sessionID });
            }
          }
          return;
        }
      }
      const failure = pending.get(sessionID);
      pending.delete(sessionID);
      if (!failure && await followLocked(sessionID))
        return;
      await fallbackLocked(sessionID, failure, true);
    }
    async function fallbackLocked(sessionID, failure, prompt, retry) {
      try {
        if (retry)
          await roleSettings.refresh();
        let bound = await ctx.storage.get(sessionID);
        if (bound?.role === "off")
          return true;
        const fallback = roleSettings.fallbackEnabled();
        const returns = !retry && fallback && roleSettings.fallbackRevert() !== "never";
        let revert = returns ? bound?.primary : undefined;
        let climbs = returns && bound?.spareSince !== undefined;
        if (!agentRoles.size && !failure && !revert && !climbs)
          return true;
        const session = await ctx.session.get({ sessionID });
        if (!retry && !idle(session))
          return false;
        const currentModel = session.model && modelRef(session.model);
        if (retry?.agent && session.agent && retry.agent !== session.agent)
          return true;
        const agent = session.agent ?? retry?.agent;
        const automaticRole = agent && agentRoles.get(agent);
        if (bound && currentModel && bound.model !== currentModel) {
          const synced = {
            role: bound.role,
            ...bound.agent !== undefined ? { agent: bound.agent } : {},
            ...bound.cooldowns ? { cooldowns: bound.cooldowns } : {},
            ...chosen(bound.role, currentModel),
            model: currentModel
          };
          await ctx.storage.set(sessionID, synced);
          bound = synced;
          revert = undefined;
          climbs = false;
          await roleRpc.events.emit("selectionChanged", { sessionID });
        }
        async function unchanged() {
          const [latest, latestBound] = await Promise.all([ctx.session.get({ sessionID }), ctx.storage.get(sessionID)]);
          return (retry !== undefined || idle(latest)) && latest.time.idle?.valueOf() === session.time.idle?.valueOf() && latest.agent === session.agent && (latest.model && modelRef(latest.model)) === currentModel && JSON.stringify(latestBound) === JSON.stringify(bound);
        }
        const agentChanged = bound?.agent !== undefined && (bound.agent !== agent || bound.role !== automaticRole);
        if (retry && agentChanged)
          return true;
        const failedTurn = !prompt && failure !== undefined;
        if (!retry && !prompt && (agentChanged || !failedTurn && agent && automaticRole && !bound))
          return false;
        if (agent && automaticRole && (!bound || agentChanged)) {
          if (currentModel !== undefined && currentModel !== bound?.model) {
            const configured = (await ctx.agent.get({ agentID: agent })).data.model;
            if (!configured || modelRef(configured) !== currentModel) {
              const synced = { role: automaticRole, agent, ...chosen(automaticRole, currentModel), model: currentModel };
              await ctx.storage.set(sessionID, synced);
              bound = synced;
              await roleRpc.events.emit("selectionChanged", { sessionID });
              if (!retry && !failedTurn)
                return true;
            }
          }
          if (!retry && !failedTurn) {
            const chain = roleSettings.configuredChain(automaticRole);
            const next = await select(ctx, chain, ["first"]);
            if (next && await unchanged()) {
              await apply(sessionID, next, {
                role: automaticRole,
                agent,
                chain: chainText(chain),
                ...chainIndex(chain, next) > 0 ? { spareSince: Date.now() } : {}
              });
            }
            return true;
          }
        }
        if (agentChanged) {
          if (await unchanged()) {
            await ctx.storage.remove(sessionID);
            await roleRpc.events.emit("selectionChanged", { sessionID });
          }
          return true;
        }
        if (!fallback || !failure && !revert && !climbs || bound && bound.model !== currentModel)
          return true;
        if (failedTurn && !retry && session.outcome !== "failed")
          return false;
        if (failure && session.model && (session.model.providerID !== failure.model.providerID || session.model.id !== failure.model.id || session.model.variant && session.model.variant !== "default" && session.model.variant !== failure.model.variant))
          return true;
        const now = Date.now();
        const cooldowns = Object.fromEntries(Object.entries(bound?.cooldowns ?? {}).filter(([, until]) => until > now));
        const role = bound?.role ?? automaticRole ?? "default";
        const roleAgent = bound ? bound.agent : automaticRole ? agent : undefined;
        const attempt = retry || session.outcome === "failed" ? failure : undefined;
        if (attempt) {
          const key = `${attempt.model.providerID}/${attempt.model.id}`;
          cooldowns[key] = Math.max(cooldowns[key] ?? 0, attempt.failedAt + cooldownMs(attempt));
        }
        let primary = bound?.primary;
        let fallbackAt = bound?.fallbackAt;
        let spareSince = bound?.spareSince;
        let next;
        async function recovered() {
          if (!revert || cooldowns[`${revert.providerID}/${revert.id}`])
            return;
          const { data } = await ctx.model.list();
          if (data.some((model) => model.enabled && model.status === "active" && model.providerID === revert.providerID && model.id === revert.id && (!revert.variant || revert.variant === "default" || model.variants.some(({ id }) => id === revert.variant)))) {
            return revert;
          }
        }
        if (now >= (fallbackAt ?? 0) + roleSettings.fallbackRevertDelayMs()) {
          next = await recovered();
          if (next) {
            primary = undefined;
            spareSince = undefined;
          }
        }
        if (!next && !attempt && climbs && session.model && now >= spareSince + roleSettings.fallbackRevertDelayMs()) {
          const chain = roleSettings.configuredChain(role);
          if (chain && roleSettings.available(role) === chain) {
            const spares = primary ? chain.slice(chainIndex(chain, primary) + 1) : chain;
            const better = await select(ctx, spares, ["first", ...Object.keys(cooldowns)]);
            if (better && chainIndex(chain, better) < chainIndex(chain, session.model)) {
              next = better;
              spareSince = primary || chainIndex(chain, better) > 0 ? now : undefined;
            }
          }
        }
        if (!next && attempt) {
          const failed = attempt.model;
          const chain = roleSettings.configuredChain(role);
          if (!chain)
            return true;
          const inChain = chain.some((entry) => parseModel(entry)?.key === catalogKey(failed.providerID, failed.id));
          next = await select(ctx, chain, [
            bound ? inChain ? "next" : "first" : "next-default",
            modelRef(failed),
            attempt.error,
            ...Object.keys(cooldowns)
          ]);
          if (next) {
            spareSince = attempt.failedAt;
            if (!primary) {
              primary = failed;
              fallbackAt = attempt.failedAt;
            }
          } else if (next = await recovered()) {
            primary = undefined;
            spareSince = undefined;
          } else if (attempt.error === "provider.no-route" && (next = await select(ctx, chain, ["first", modelRef(failed), ...Object.keys(cooldowns)]))) {
            primary ??= failed;
            fallbackAt ??= attempt.failedAt;
            spareSince = attempt.failedAt;
          } else {
            if (bound && cooldowns[`${failed.providerID}/${failed.id}`] > now && await unchanged()) {
              await ctx.storage.set(sessionID, { ...bound, cooldowns });
            }
            return true;
          }
        }
        if (!next)
          return true;
        if (await unchanged()) {
          await apply(sessionID, next, {
            role,
            ...roleAgent ? { agent: roleAgent } : {},
            ...bound?.chain !== undefined ? { chain: bound.chain } : {},
            ...bound?.manual ? { manual: true } : {},
            ...primary ? { primary, fallbackAt } : {},
            ...spareSince !== undefined ? { spareSince } : {},
            cooldowns
          }, true);
          if (retry)
            retry.decision = { retry: true, delay: 0 };
        }
        return true;
      } catch (error) {
        console.warn("opencode-roles: fallback skipped", error instanceof Error ? error.message : error);
        return false;
      }
    }
    async function unavailableModel(sessionID, error) {
      if (error.type !== "provider.no-route")
        return;
      const session = await ctx.session.get({ sessionID });
      if (session.location?.directory !== ctx.location.directory)
        return;
      return session.model && namesModel(error.message, session.model) ? session.model : undefined;
    }
    await ctx.session.hook("retry", async (event) => {
      if (forgetAccount && event.model.providerID === "openai" && event.decision.retry && event.decision.delay === 0)
        return;
      const error = fallbackError(event.error, true);
      if (!error)
        return;
      for (const rotate of accountRotators()) {
        if (await rotate(event).catch(() => false))
          return;
      }
      await locked(event.sessionID, async () => {
        const failedAt = Date.now();
        await fallbackLocked(event.sessionID, {
          model: event.model,
          error,
          failedAt,
          retryAfterMs: longerDelay(event.error, failedAt)
        }, false, event);
      });
    });
    await ctx.session.hook("prompt", (event) => locked(event.sessionID, () => promptHook(event)));
    (async () => {
      for await (const event of ctx.event.subscribe({ types: eventTypes, signal: controller.signal })) {
        try {
          const { sessionID, model, error } = event.data;
          const step = active.get(sessionID);
          if (event.type === "session.step.started") {
            if (model && event.location?.directory === ctx.location.directory && (!step || event.created >= step.created)) {
              active.set(sessionID, { model, created: event.created });
              pending.delete(sessionID);
            }
            continue;
          }
          if (event.type === "session.execution.failed" && step && (event.created < step.created || model && modelRef(model) !== modelRef(step.model)))
            continue;
          forgetAccount?.(sessionID);
          active.delete(sessionID);
          pending.delete(sessionID);
          if (event.type === "session.execution.succeeded" || event.type === "session.execution.failed" || event.type === "session.execution.interrupted") {
            const bound = await ctx.storage.get(sessionID);
            if (bound?.oneShot) {
              await locked(sessionID, () => restoreLocked(sessionID));
              continue;
            }
          }
          if ((event.type === "session.execution.succeeded" || event.type === "session.execution.interrupted") && await locked(sessionID, () => followLocked(sessionID)))
            continue;
          if (!roleSettings.fallbackEnabled())
            continue;
          if (event.type === "session.execution.succeeded") {
            const bound = await ctx.storage.get(sessionID);
            if (bound?.primary || bound?.spareSince !== undefined)
              await locked(sessionID, () => fallbackLocked(sessionID, undefined, false));
            continue;
          }
          if (event.type === "session.execution.failed" && error) {
            const type = fallbackError(error, false);
            const failed = type && (step?.model ?? await unavailableModel(sessionID, error));
            if (!type || !failed)
              continue;
            const failure = { model: failed, error: type, failedAt: event.created, retryAfterMs: longerDelay(error, event.created) };
            pending.set(sessionID, failure);
            locked(sessionID, async () => {
              if (pending.get(sessionID) === failure && await fallbackLocked(sessionID, failure, false) && pending.get(sessionID) === failure)
                pending.delete(sessionID);
            }).catch((error) => {
              console.warn("opencode-roles: fallback skipped", error instanceof Error ? error.message : error);
            });
          }
          if (event.type === "session.deleted")
            await ctx.storage.remove(sessionID);
        } catch (error) {
          console.warn("opencode-roles: event skipped", event.type, error instanceof Error ? error.message : error);
        }
      }
    })().catch((error) => {
      if (!controller.signal.aborted)
        console.warn("opencode-roles: event subscription stopped", error);
    });
    followFleet().catch((error) => {
      if (!controller.signal.aborted)
        console.warn("opencode-roles: edited roles not applied to idle sessions", error);
    });
    return () => controller.abort();
  }
};
export {
  src_default as default
};

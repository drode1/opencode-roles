const quotaErrors = new Set([
  "provider.quota",
  "provider.free-limit",
  "provider.go-limit",
  "provider.chatgpt-limit",
  "provider.chatgpt-workspace-limit",
  "provider.model-budget-limit",
])

const weekMs = 8 * 24 * 60 * 60 * 1000

function positive(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined
}

function retryAfter(headers: unknown, now: number): number | undefined {
  if (!headers || typeof headers !== "object") return
  const value = Object.entries(headers).find(([name]) => name.toLowerCase() === "retry-after")?.[1]
  if (typeof value !== "string" && typeof value !== "number") return
  const seconds = Number(value)
  if (Number.isFinite(seconds)) return seconds > 0 ? Math.min(seconds * 1000, weekMs) : undefined
  const date = Date.parse(String(value))
  if (Number.isNaN(date)) return
  return Math.min(Math.max(date - now, 0), weekMs)
}

function bodyDelay(body: string | undefined, now: number): number | undefined {
  if (!body) return
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return
  }
  if (!parsed || typeof parsed !== "object") return
  const record = parsed as Record<string, unknown>
  const error = record.error && typeof record.error === "object" ? record.error as Record<string, unknown> : record
  const seconds = positive(error.resets_in_seconds)
  if (seconds) return Math.min(seconds * 1000, weekMs)
  const resetsAt = positive(error.resets_at)
  // OpenCode Go reports its reset only as the upstream Retry-After header copied into the body.
  if (!resetsAt) return retryAfter(record.headers, now)
  return Math.min(Math.max(resetsAt * 1000 - now, 0), weekMs)
}

export function longerDelay(error: {
  type: string
  retryAfterMs?: number
  response?: { body?: string }
}, now = Date.now()): number | undefined {
  const reported = error.retryAfterMs && error.retryAfterMs > 0 ? error.retryAfterMs : undefined
  if (!quotaErrors.has(error.type)) return reported
  const reset = bodyDelay(error.response?.body, now)
  if (reported === undefined) return reset
  if (reset === undefined) return reported
  return Math.max(reported, reset)
}

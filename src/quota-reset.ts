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
  if (!resetsAt) return retryAfter(record.headers ?? error.headers, now)
  return Math.min(Math.max(resetsAt * 1000 - now, 0), weekMs)
}

export function longerDelay(error: {
  retryAfterMs?: number
  response?: { body?: string; headers?: unknown }
}, now = Date.now()): number | undefined {
  const reset = bodyDelay(error.response?.body, now)
  return Math.max(positive(error.retryAfterMs) ?? 0, reset ?? 0, retryAfter(error.response?.headers, now) ?? 0) || undefined
}

import { expect, test } from "bun:test"
import { longerDelay } from "../quota-reset.ts"

const week = JSON.stringify({
  error: { type: "usage_limit_reached", resets_in_seconds: 358997, resets_at: 1_796_905_601 },
})

test("a quota error waits until the provider reset, not a short retry", () => {
  expect(longerDelay({
    type: "provider.quota",
    retryAfterMs: 30_000,
    response: { body: week },
  })).toBe(358_997_000)
})

test("a quota error without a reset keeps the reported retry", () => {
  expect(longerDelay({ type: "provider.quota", retryAfterMs: 30_000 })).toBe(30_000)
})

test("a rate limit ignores a long reset in the body", () => {
  expect(longerDelay({
    type: "provider.rate-limit",
    retryAfterMs: 30_000,
    response: { body: week },
  })).toBe(30_000)
})

test("a quota error uses resets_at when the remaining seconds are absent", () => {
  const now = 1_000_000
  expect(longerDelay({
    type: "provider.quota",
    response: { body: JSON.stringify({ resets_at: (now + 120_000) / 1000 }) },
  }, now)).toBe(120_000)
})

test("a quota pause is capped at eight days", () => {
  expect(longerDelay({
    type: "provider.quota",
    response: { body: JSON.stringify({ error: { resets_in_seconds: 20 * 24 * 60 * 60 } }) },
  }, 1_000)).toBe(8 * 24 * 60 * 60 * 1000)
})

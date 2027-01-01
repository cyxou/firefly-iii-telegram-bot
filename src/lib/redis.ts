import process from 'node:process'
import { Redis } from 'ioredis'

// Reads REDIS_URL directly instead of going through the config singleton so
// test setup files can point tests at an isolated DB (see __tests__/e2e/setup.ts)
// before this module is imported. ioredis connects lazily on first command.
export const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379'

// Scheme, host and port of a Redis URL, for log messages — never the userinfo,
// so a redis://:password@… target cannot leak its password into the boot error.
// Never throws and never echoes the input: whatever does not parse into a host
// becomes a fixed placeholder. That includes "host:6379" without a scheme, which
// URL() parses as a scheme with an empty host (echoing that "scheme" would echo
// a fragment of the raw value).
export function redisTarget(url: string): string {
  try {
    const { protocol, host } = new URL(url)
    if (host) return `${protocol}//${host}`
  } catch {
    // Not a URL at all: fall through to the placeholder.
  }
  return '(unparseable REDIS_URL)'
}

export const redis = new Redis(REDIS_URL, {
  lazyConnect: true,
  maxRetriesPerRequest: 1,
})
